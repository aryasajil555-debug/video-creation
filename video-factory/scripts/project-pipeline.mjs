#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateComfyImage, generateWanVideoClip, getComfyImageGenerationCapability, getWanVideoSettings } from "../lib/comfyui.mjs";
import { buildSceneImagePrompt, buildSceneVideoPrompt, evaluateVisualRelevance, passesVisualQualityGate, rankSceneAssets } from "../lib/visual-relevance.mjs";
import { getOllamaConfig } from "../lib/ollama-config.mjs";
import { projectDirectory, readProject, resolveNpx, saveProject, stageState } from "../lib/projects.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const modelRoot = join(homedir(), ".cache", "hyperframes");
const voiceModel = process.env.KOKORO_MODEL || join(modelRoot, "tts", "models", "kokoro-v1.0.onnx");
const voicePack = process.env.KOKORO_VOICES || join(modelRoot, "tts", "voices", "voices-v1.0.bin");
const pythonPath = process.env.KOKORO_PYTHON || join(projectRoot, ".venv-audio", "bin", "python");
const synthScript = process.env.KOKORO_SYNTH_SCRIPT || join(modelRoot, "tts", "synth-v4.py");
const whisperCli = process.env.WHISPER_CLI || join(modelRoot, "whisper", "whisper.cpp", "build", "bin", "whisper-cli");
const whisperModel = process.env.WHISPER_MODEL || join(modelRoot, "whisper", "models", "ggml-small.en.bin");

function run(command, args, cwd, onOutput = () => {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    const capture = (chunk) => {
      buffer = `${buffer}${chunk.toString()}`.slice(-8000);
      onOutput(chunk.toString());
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => code === 0
      ? resolvePromise(buffer)
      : rejectPromise(new Error(buffer.trim().slice(-2000) || `${command} stopped (${signal ?? code}).`)));
  });
}

async function extractReviewFrames(videoPath, durationSeconds) {
  const directory = await mkdtemp(join(tmpdir(), "video-factory-visual-review-"));
  try {
    const lastSafeTimestamp = Math.max(0.01, durationSeconds - 0.04);
    const timestamps = [0.05, 0.35, 0.65, 0.9]
      .map((fraction) => Math.min(lastSafeTimestamp, Math.max(0.01, durationSeconds * fraction)))
      .sort((a, b) => a - b);
    const frames = [];
    for (const [index, timestamp] of timestamps.entries()) {
      const framePath = join(directory, `frame-${index}.jpg`);
      await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(timestamp), "-i", videoPath, "-frames:v", "1", "-vf", "scale=512:-2", "-q:v", "4", framePath], projectRoot);
      frames.push((await readFile(framePath)).toString("base64"));
    }
    return frames;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function summarizeFrameDeltas(output) {
  const deltas = [...String(output || "").matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)]
    .map((match) => Number(match[1]))
    .filter(Number.isFinite);
  if (deltas.length < 2) return { status: "unavailable", reason: "FFmpeg did not return enough frame-difference samples.", samples: deltas.length };
  const mean = deltas.reduce((sum, value) => sum + value, 0) / deltas.length;
  const peak = Math.max(...deltas);
  return {
    status: mean >= 0.25 ? "passed" : "failed",
    present: mean >= 0.25,
    meanLumaDelta: Number(mean.toFixed(3)),
    peakLumaDelta: Number(peak.toFixed(3)),
    samples: deltas.length,
    reason: mean >= 0.25 ? "Frame-to-frame pixel differences confirm temporal motion." : "The clip is too static to verify meaningful movement.",
  };
}

async function measureVideoMotion(videoPath) {
  let output = "";
  try {
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", videoPath, "-vf", "tblend=all_mode=difference,signalstats,metadata=print:file=-", "-an", "-f", "null", "-"], projectRoot, (chunk) => {
      output = `${output}${chunk}`.slice(-200_000);
    });
    return summarizeFrameDeltas(output);
  } catch (error) {
    return { status: "unavailable", reason: error.message };
  }
}

async function persist(project, activeStage, status, message, extra = {}) {
  project.activeStage = activeStage;
  project.status = status;
  project.stages[activeStage] = stageState(status, message, extra);
  await saveProject(project);
}

export function getNarrationRetrySpeed(baseSpeed, speechDuration, sceneDuration, maxMultiplier = 1.15) {
  if (![baseSpeed, speechDuration, sceneDuration, maxMultiplier].every(Number.isFinite)
    || baseSpeed <= 0 || speechDuration <= 0 || sceneDuration <= 0 || maxMultiplier <= 1) return null;
  const targetDuration = sceneDuration * 0.97;
  if (speechDuration <= targetDuration) return null;
  const suggestedSpeed = baseSpeed * (speechDuration / targetDuration) * 1.015;
  const retrySpeed = Math.min(suggestedSpeed, baseSpeed * maxMultiplier);
  return retrySpeed > baseSpeed ? Number(retrySpeed.toFixed(3)) : null;
}

export function alignStoryboardToNarration(storyboard, speechDurations, { minTempo = 0.85, maxTempo = 1.18, fps = 30 } = {}) {
  if (!Array.isArray(storyboard?.scenes) || storyboard.scenes.length === 0 || !Array.isArray(speechDurations) || speechDurations.length !== storyboard.scenes.length) {
    throw new Error("Every storyboard scene needs a measured narration duration before timeline alignment.");
  }
  if (!(Number.isFinite(minTempo) && Number.isFinite(maxTempo) && minTempo > 0 && maxTempo > minTempo && Number.isFinite(fps) && fps > 0)) {
    throw new Error("Invalid narration pacing or frame-rate settings.");
  }
  let cursorFrames = 0;
  const scenes = storyboard.scenes.map((scene, index) => {
    const speechDuration = speechDurations[index];
    if (!Number.isFinite(speechDuration) || speechDuration <= 0 || !Number.isFinite(scene.durationSeconds) || scene.durationSeconds <= 0) {
      throw new Error(`Scene ${index + 1} has an invalid visual or narration duration.`);
    }
    const plannedFrames = Math.max(1, Math.round(scene.durationSeconds * fps));
    const fastestFitFrames = Math.max(1, Math.ceil((speechDuration / maxTempo) * fps));
    const slowestFitFrames = Math.max(1, Math.floor((speechDuration / minTempo) * fps));
    let targetFrames = plannedFrames;
    if (plannedFrames < fastestFitFrames) targetFrames = fastestFitFrames;
    else if (plannedFrames > slowestFitFrames) targetFrames = slowestFitFrames;
    targetFrames = Math.max(1, targetFrames);
    const durationSeconds = targetFrames / fps;
    const tempo = speechDuration / durationSeconds;
    if (tempo < minTempo - 0.01 || tempo > maxTempo + 0.01) {
      throw new Error(`Scene ${index + 1} requires an unsafe narration pace (${tempo.toFixed(2)}×).`);
    }
    const aligned = {
      ...scene,
      startSeconds: cursorFrames / fps,
      durationSeconds,
      narrationDurationSeconds: speechDuration,
      narrationTempo: Number(tempo.toFixed(5)),
    };
    cursorFrames += targetFrames;
    return aligned;
  });
  return {
    ...storyboard,
    scenes,
    totalDurationSeconds: cursorFrames / fps,
    narrationTimeline: {
      fps,
      minTempo,
      maxTempo,
      originalDurationSeconds: storyboard.totalDurationSeconds,
      adjusted: scenes.some((scene, index) => Math.abs(scene.durationSeconds - storyboard.scenes[index].durationSeconds) > 0.001),
    },
  };
}

async function synthesizeScene(scene, output, speed, onOutput = () => {}) {
  await run(pythonPath, [synthScript, voiceModel, voicePack, scene.narration, process.env.KOKORO_VOICE || "af_nova", String(speed), output, process.env.KOKORO_LANGUAGE || "en-us"], projectRoot, onOutput);
  const trimmedOutput = `${output}.trimmed.wav`;
  await run("ffmpeg", [
    "-hide_banner", "-y", "-i", output,
    "-af", "silenceremove=start_periods=1:start_duration=0.08:start_threshold=-50dB:stop_periods=1:stop_duration=0.12:stop_threshold=-50dB",
    "-c:a", "pcm_s16le", trimmedOutput,
  ], projectRoot, onOutput);
  await rename(trimmedOutput, output);
  const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output], projectRoot);
  return Number(probe.trim());
}

const MOTIONS = new Set(["ken-burns-in", "ken-burns-out", "pan-left", "pan-right", "parallax", "draw-on", "kinetic-type", "orbit"]);
const LAYOUTS = new Set(["full-bleed", "split-left", "split-right", "editorial", "centered"]);
const TRANSITIONS = new Set(["cut", "push-left", "push-right", "zoom", "mask-reveal"]);
const GRAPHICS = new Set(["network", "timeline", "workflow", "radial", "bars", "orbit"]);

export async function writeComposition(directory, storyboard, format, approvedAssets = [], generatedVideos = []) {
  const profiles = {
    landscape: { width: 1920, height: 1080, fontSize: 82, smallSize: 18, padding: 104 },
    portrait: { width: 1080, height: 1920, fontSize: 76, smallSize: 20, padding: 72 },
    square: { width: 1080, height: 1080, fontSize: 70, smallSize: 17, padding: 76 },
  };
  const profile = profiles[format];
  if (!profile) throw new Error(`Unsupported video format: ${format}`);
  const total = storyboard.totalDurationSeconds;
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const assets = new Map(approvedAssets.map((asset) => [asset.assetId, asset]));
  const generatedByScene = new Map(generatedVideos.map((clip) => [clip.sceneId, clip]));
  const graphicSvg = (type, index) => {
    const id = `g${index}`;
    const common = `fill="none" stroke="url(#${id})" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"`;
    const content = {
      network: `<path class="draw-path" ${common} d="M120 210 270 130 420 230 570 120 720 210 870 115 1020 230"/><path class="draw-path" ${common} d="M270 130 330 390 570 120 610 400 870 115 910 380"/><g fill="#f2f5ff"><circle cx="120" cy="210" r="9"/><circle cx="270" cy="130" r="9"/><circle cx="420" cy="230" r="9"/><circle cx="570" cy="120" r="9"/><circle cx="720" cy="210" r="9"/><circle cx="870" cy="115" r="9"/><circle cx="1020" cy="230" r="9"/><circle cx="330" cy="390" r="7"/><circle cx="610" cy="400" r="7"/><circle cx="910" cy="380" r="7"/></g>`,
      timeline: `<path class="draw-path" ${common} d="M90 390H1040"/><path class="draw-path" ${common} d="M160 345V230H360V345M420 345V170H620V345M680 345V110H880V345"/><circle class="graphic-pulse" cx="890" cy="110" r="18" fill="#ff5269"/>`,
      workflow: `<path class="draw-path" ${common} d="M180 250H430M560 250H810M310 275V390H690V275"/><rect class="graphic-node" x="90" y="170" width="190" height="150" rx="24"/><rect class="graphic-node" x="430" y="170" width="190" height="150" rx="24"/><rect class="graphic-node" x="770" y="170" width="190" height="150" rx="24"/><path class="draw-path" ${common} d="M310 390H690"/>`,
      radial: `<circle class="radial-ring" cx="560" cy="260" r="90" ${common}/><circle class="radial-ring" cx="560" cy="260" r="165" ${common}/><circle class="radial-ring" cx="560" cy="260" r="245" ${common}/><circle class="graphic-pulse" cx="560" cy="260" r="24" fill="#ff5269"/>`,
      bars: `<path class="draw-path" ${common} d="M120 410H1020M180 400V300H330V400M410 400V215H560V400M640 400V130H790V400M870 400V205H1000V400"/>`,
      orbit: `<ellipse class="orbit-line" cx="560" cy="260" rx="330" ry="120" ${common}/><ellipse class="orbit-line" cx="560" cy="260" rx="330" ry="120" ${common} transform="rotate(58 560 260)"/><ellipse class="orbit-line" cx="560" cy="260" rx="330" ry="120" ${common} transform="rotate(-58 560 260)"/><circle class="graphic-pulse" cx="560" cy="260" r="25" fill="#ff5269"/>`,
    }[type] || "";
    return `<svg class="graphic-svg" viewBox="0 0 1120 520" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#ff5368"/><stop offset="1" stop-color="#9f9bff"/></linearGradient></defs>${content}</svg>`;
  };
  const words = (value) => String(value ?? "").trim().split(/\s+/).filter(Boolean).map((word) => `<span class="kinetic-word">${esc(word)}</span>`).join(" ");
  const scenes = storyboard.scenes.map((rawScene, index) => {
    const scene = {
      ...rawScene,
      visualMode: rawScene.visualMode || "inspired-graphic",
      motionPreset: MOTIONS.has(rawScene.motionPreset) ? rawScene.motionPreset : ["ken-burns-in", "pan-left", "draw-on", "kinetic-type"][index % 4],
      layoutPreset: LAYOUTS.has(rawScene.layoutPreset) ? rawScene.layoutPreset : ["full-bleed", "split-right", "split-left", "editorial", "centered"][index % 5],
      transition: TRANSITIONS.has(rawScene.transition) ? rawScene.transition : ["mask-reveal", "push-left", "zoom", "push-right", "cut"][index % 5],
      graphicType: GRAPHICS.has(rawScene.graphicType) ? rawScene.graphicType : ["orbit", "network", "timeline", "workflow", "radial"][index % 5],
    };
    const sceneAssets = scene.visualMode === "source-image" ? (scene.assetIds || []).map((assetId) => assets.get(assetId)).filter(Boolean).slice(0, 2) : [];
    const hasSourceImage = sceneAssets.length > 0;
    const candidateVideo = generatedByScene.get(scene.id);
    const hasGeneratedVideo = scene.visualMode === "generated-video" && /^assets\/generated\/[a-zA-Z0-9._-]+\.mp4$/.test(candidateVideo?.relativePath || "");
    if (scene.visualMode === "source-image" && !hasSourceImage) throw new Error(`Scene ${scene.title} requires its approved, relevant website image; none is available.`);
    if (scene.visualMode === "generated-video" && !hasGeneratedVideo) throw new Error(`Scene ${scene.title} requires a reviewed and approved generated clip; refusing to substitute generic graphics.`);
    if (scene.visualMode === "inspired-graphic" && !hasSourceImage) throw new Error(`Scene ${scene.title} still uses a generic inspired-graphic fallback. Add a matched website image, choose generated video, or explicitly create a data visualization.`);
    const mode = hasGeneratedVideo ? "generated-video" : hasSourceImage ? "source-image" : scene.visualMode === "kinetic-type" ? "kinetic-type" : scene.visualMode === "data-visualization" ? "data-visualization" : "inspired-graphic";
    const layout = hasSourceImage && scene.layoutPreset === "full-bleed" ? (index % 2 ? "split-right" : "split-left") : scene.layoutPreset;
    const images = sceneAssets.map((asset, assetIndex) => `<img class="visual-image image-layer image-layer-${assetIndex + 1}" src="${esc(asset.relativePath)}" alt="${esc(asset.alt || "Approved website image")}" data-layer="${assetIndex}"/>`).join("");
    const visual = hasGeneratedVideo
      ? ""
      : hasSourceImage
      ? `<div class="visual-media">${images}<div class="visual-sheen"></div></div>`
      : scene.visualMode === "kinetic-type"
        ? ""
        : `<div class="visual-art art-${esc(scene.graphicType)}">${graphicSvg(scene.graphicType, index)}<div class="art-grid"></div><div class="art-orb"></div>${Array.from({ length: 10 }, (_, particle) => `<i class="particle" style="--px:${(particle * 37 + index * 19) % 97}%;--py:${(particle * 53 + index * 13) % 91}%;--delay:${(particle % 5) * 0.17}s"></i>`).join("")}</div>`;
    const copy = layout === "centered" ? "copy-centered" : layout === "split-left" ? "copy-right" : layout === "split-right" ? "copy-left" : layout === "editorial" ? "copy-editorial" : "copy-bottom";
    return `
    <section id="${esc(scene.id)}" class="clip scene scene-${esc(scene.id)} mode-${mode} layout-${esc(layout)} motion-${esc(scene.motionPreset)} transition-${esc(scene.transition)}" data-start="${scene.startSeconds}" data-duration="${scene.durationSeconds}" data-track-index="${scene.id.replace(/\D/g, "")}">
      ${visual}
      <div class="visual-vignette"></div><div class="visual-grain"></div>
      <div class="scene-shell ${copy}">
        <p class="scene-index"><span>${String(index + 1).padStart(2, "0")}</span><i></i><span>${String(storyboard.scenes.length).padStart(2, "0")}</span></p>
        <p class="scene-kicker">${esc(scene.title)}</p>
        <h1>${words(scene.onScreen)}</h1>
        <div class="scene-footer"><span>${esc(storyboard.projectName || "VIDEO STORY")}</span><span>${mode === "source-image" ? "SOURCE VISUAL" : mode === "generated-video" ? "AI-GENERATED VIDEO" : "MOTION STUDY"}</span></div>
      </div>
      <div class="transition-shape" aria-hidden="true"></div>
    </section>`;
  }).join("\n");
  const generatedVideoTracks = storyboard.scenes.flatMap((scene) => {
    const clip = generatedByScene.get(scene.id);
    if (!clip || !/^assets\/generated\/[a-zA-Z0-9._-]+\.mp4$/.test(clip.relativePath || "")) return [];
    const playbackRate = Number.isFinite(clip.playbackRate) ? Math.max(0.1, Math.min(10, clip.playbackRate)) : 1;
    return [`<div class="generated-video-frame generated-video-frame-${esc(scene.id)}"><video id="generated-video-${esc(scene.id)}" class="clip generated-video-clip" data-start="${scene.startSeconds}" data-duration="${scene.durationSeconds}" data-media-start="0" data-playback-rate="${playbackRate}" data-track-index="0" muted playsinline preload="auto" src="${esc(clip.relativePath)}"></video></div>`];
  }).join("\n");
  const generatedVideoMotion = generatedVideos.flatMap((clip) => {
    const scene = storyboard.scenes.find((item) => item.id === clip.sceneId);
    if (!scene || !generatedByScene.has(scene.id)) return [];
    const selector = `.generated-video-frame-${esc(scene.id)}`;
    return [`tl.fromTo("${selector}",{scale:1.025,xPercent:-1},{scale:1.085,xPercent:1,duration:${scene.durationSeconds},ease:"none"},${scene.startSeconds});`];
  }).join("");
  let template = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=${profile.width},height=${profile.height}"><script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script><style>
    *{box-sizing:border-box}html,body{width:${profile.width}px;height:${profile.height}px;margin:0;overflow:hidden;background:#08070b;color:#fff;font-family:Inter,Arial,sans-serif}#root{position:relative;width:${profile.width}px;height:${profile.height}px;overflow:hidden;background:#08070b}.scene{--pad:${profile.padding}px;--scene-accent:#ff5368;position:absolute;inset:0;width:${profile.width}px;height:${profile.height}px;padding:var(--pad);overflow:hidden;background:radial-gradient(ellipse at 74% 20%,#3b286a99,transparent 48%),linear-gradient(135deg,#100b18,#1a0e22 54%,#08070b);opacity:0;isolation:isolate}.scene:nth-of-type(4n+2){--scene-accent:#8f8bff;background:radial-gradient(ellipse at 24% 22%,#29275d99,transparent 48%),linear-gradient(125deg,#0b0d1b,#17142b 56%,#09070c)}.scene:nth-of-type(4n+3){--scene-accent:#6de0d0;background:radial-gradient(ellipse at 75% 78%,#134f5099,transparent 48%),linear-gradient(135deg,#081616,#102627 58%,#070b0d)}.scene:nth-of-type(4n){--scene-accent:#ffc276;background:radial-gradient(ellipse at 18% 82%,#4f2c2199,transparent 48%),linear-gradient(135deg,#1c100e,#291616 56%,#090707)}.visual-media,.visual-art{position:absolute;inset:-3%;overflow:hidden;z-index:-3}.visual-image{position:absolute;width:100%;height:100%;object-fit:cover;filter:saturate(.88) contrast(1.05);transform:scale(1.12);will-change:transform}.image-layer-2{opacity:.42;mix-blend-mode:screen;mask-image:linear-gradient(90deg,transparent 25%,#000 85%)}.visual-sheen{position:absolute;inset:0;background:linear-gradient(110deg,#09070a8c 0%,#09070a20 55%,#09070a66 100%);mix-blend-mode:multiply}.visual-vignette{position:absolute;inset:0;z-index:-2;background:linear-gradient(0deg,#070609eb 0%,#070609bf 28%,transparent 72%),linear-gradient(90deg,#09070a66,transparent 52%,#09070a33);pointer-events:none}.visual-grain{position:absolute;inset:0;z-index:2;opacity:.1;pointer-events:none;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 180 180' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.82' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.23'/%3E%3C/svg%3E")}.visual-art{background:radial-gradient(ellipse at 50% 50%,#ffffff12,transparent 62%)}.art-grid{position:absolute;inset:0;opacity:.22;background-image:linear-gradient(#ffffff12 1px,transparent 1px),linear-gradient(90deg,#ffffff12 1px,transparent 1px);background-size:70px 70px;mask-image:radial-gradient(ellipse,#000,transparent 72%)}.graphic-svg{position:absolute;inset:10% 5%;width:90%;height:80%;overflow:visible;opacity:.86;will-change:transform}.draw-path{stroke-dasharray:1800;stroke-dashoffset:1800}.graphic-node{fill:#fff0;stroke:#ffffff55;stroke-width:2}.graphic-pulse{filter:drop-shadow(0 0 20px var(--scene-accent))}.radial-ring,.orbit-line{transform-box:fill-box;transform-origin:center;opacity:.6}.art-orb{position:absolute;width:35vw;height:35vw;max-width:740px;max-height:740px;right:8%;top:12%;border:1px solid #ffffff18;border-radius:50%;box-shadow:0 0 0 50px #ffffff08,0 0 0 110px #ffffff04;will-change:transform}.particle{position:absolute;left:var(--px);top:var(--py);width:4px;height:4px;border-radius:50%;background:var(--scene-accent);box-shadow:0 0 18px var(--scene-accent);opacity:.45}.motion-accent{position:absolute;z-index:1;right:var(--pad);top:var(--pad);display:flex;gap:8px;align-items:center}.motion-accent span{width:7px;height:7px;border-radius:50%;background:var(--scene-accent);box-shadow:0 0 16px var(--scene-accent);opacity:.8}.motion-accent span:nth-child(2){width:34px;height:1px;border-radius:0}.scene-shell{position:relative;z-index:3;display:flex;flex-direction:column;justify-content:center;min-height:100%;padding-bottom:220px;max-width:${format === "landscape" ? "1280px" : "900px"};will-change:transform,opacity}.copy-right{margin-left:auto;margin-right:0;max-width:40%;}.copy-left{margin-left:0;margin-right:auto;max-width:40%;}.copy-centered{max-width:1050px;margin:auto;text-align:center;align-items:center;justify-content:center}.copy-editorial{max-width:70%;justify-content:center}.copy-bottom{max-width:74%;justify-content:center}.scene-index{display:flex;align-items:center;gap:13px;margin:0 0 25px;color:#ffffffa8;font:600 ${profile.smallSize}px ui-monospace,monospace;letter-spacing:.12em}.scene-index i{width:66px;height:1px;background:var(--scene-accent);box-shadow:0 0 12px var(--scene-accent)}.scene-kicker{margin:0 0 16px;color:var(--scene-accent);font:650 ${profile.smallSize}px ui-monospace,monospace;letter-spacing:.14em;text-transform:uppercase}.scene h1{max-width:1180px;margin:0;color:#fff;font-size:${profile.fontSize}px;line-height:1.02;font-weight:720;letter-spacing:-.06em;text-shadow:0 8px 55px #0009}.kinetic-word{display:inline-block;will-change:transform,opacity}.scene-footer{position:absolute;right:var(--pad);top:var(--pad);left:auto;display:flex;justify-content:flex-end;align-items:center;gap:18px;padding:8px 12px;border:1px solid #ffffff26;border-radius:99px;background:#09070a75;color:#ffffffb8;font:10px ui-monospace,monospace;letter-spacing:.16em}.transition-shape{position:absolute;z-index:5;inset:0;background:var(--scene-accent);transform:scaleX(0);transform-origin:left;pointer-events:none;mix-blend-mode:screen}.transition-push-left .scene-shell{transform:translateX(7%)}.transition-push-right .scene-shell{transform:translateX(-7%)}.layout-split-left .visual-media,.layout-split-left .visual-art{clip-path:polygon(0 0,58% 0,58% 100%,0 100%)}.layout-split-right .visual-media,.layout-split-right .visual-art{clip-path:polygon(42% 0,100% 0,100% 100%,42% 100%)}.layout-editorial .scene-kicker{font-size:${profile.smallSize * 1.2}px}.layout-centered .scene-index{justify-content:center}.layout-centered .scene-footer{text-align:left}.scene:nth-of-type(1) .visual-vignette{background:linear-gradient(0deg,#070609eb 0%,#070609bf 28%,transparent 72%),radial-gradient(ellipse at 70% 30%,transparent,#09070a55 90%)}
  </style></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="${total}" data-width="${profile.width}" data-height="${profile.height}" data-fps="30">${scenes}<audio class="clip" data-start="0" data-duration="${total}" data-volume="1" src="../audio/narration.wav"></audio><audio class="clip" data-start="0" data-duration="${total}" data-volume="0.13" src="../audio/music-bed.wav"></audio></div><script>window.__timelines=window.__timelines||{};const tl=gsap.timeline({paused:true});${storyboard.scenes.map((raw,index)=>{const s={...raw,motionPreset:raw.visualMode==="generated-video"?"none":MOTIONS.has(raw.motionPreset)?raw.motionPreset:["ken-burns-in","pan-left","draw-on","kinetic-type"][index%4],transition:TRANSITIONS.has(raw.transition)?raw.transition:["mask-reveal","push-left","zoom","push-right","cut"][index%5]};const cls=`.scene-${esc(s.id)}`;const start=s.startSeconds;const d=Math.min(.95,Math.max(.3,s.durationSeconds*.24));const image=cls+" .visual-image";const shell=cls+" .scene-shell";const words=cls+" .kinetic-word";const paths=cls+" .draw-path";const particles=cls+" .particle";let motion="";if(s.visualMode==="generated-video")motion="";else if(s.visualMode==="source-image"&&s.motionPreset==="ken-burns-out")motion=`tl.fromTo("${image}",{scale:1.32,xPercent:2,yPercent:0},{scale:1.08,xPercent:-2,yPercent:-2,duration:${s.durationSeconds},ease:"none"},${start});`;else if(s.visualMode==="source-image"&&s.motionPreset==="pan-left")motion=`tl.fromTo("${image}",{scale:1.16,xPercent:6},{scale:1.18,xPercent:-6,duration:${s.durationSeconds},ease:"none"},${start});`;else if(s.visualMode==="source-image"&&s.motionPreset==="pan-right")motion=`tl.fromTo("${image}",{scale:1.18,xPercent:-6},{scale:1.16,xPercent:6,duration:${s.durationSeconds},ease:"none"},${start});`;else if(s.visualMode==="source-image"&&s.motionPreset==="parallax")motion=`tl.fromTo("${image}",{scale:1.15,xPercent:4,yPercent:2},{scale:1.27,xPercent:-4,yPercent:-2,duration:${s.durationSeconds},ease:"none"},${start});`;else if(s.visualMode==="source-image"&&s.motionPreset==="orbit")motion=`tl.to("${image}",{scale:1.2,xPercent:3,duration:${s.durationSeconds},ease:"none"},${start});`;else if(s.visualMode==="source-image")motion=`tl.fromTo("${image}",{scale:1.1,xPercent:0},{scale:1.2,xPercent:${index%2?3:-3},duration:${s.durationSeconds},ease:"none"},${start});`;else if(s.visualMode==="kinetic-type"||s.motionPreset==="kinetic-type")motion=`tl.fromTo("${words}",{y:48,opacity:0,rotateX:-22},{y:0,opacity:1,rotateX:0,stagger:.035,duration:${d},ease:"power3.out"},${start+.18});tl.to("${cls} .graphic-svg",{scale:1.08,x:24,rotation:1.5,duration:${s.durationSeconds},ease:"none"},${start});`;else if(s.motionPreset==="orbit")motion=`tl.to("${cls} .art-orb",{rotation:28,scale:1.08,duration:${s.durationSeconds},ease:"none"},${start});tl.to("${cls} .orbit-line",{rotation:24,transformOrigin:"center",stagger:.15,duration:${s.durationSeconds},ease:"none"},${start});`;else motion=`tl.to("${paths}",{strokeDashoffset:0,stagger:.08,duration:${d},ease:"power2.out"},${start+.15});tl.to("${cls} .graphic-svg",{scale:1.08,x:24,rotation:1.5,duration:${s.durationSeconds},ease:"none"},${start});tl.to("${cls} .art-orb",{x:-26,y:18,scale:1.08,duration:${s.durationSeconds},ease:"sine.inOut"},${start});`;const shellMotion=s.transition==="push-left"?`x:90`:(s.transition==="push-right"?`x:-90`:`y:26`);const transition=s.transition==="mask-reveal"?`tl.fromTo("${cls}",{clipPath:"inset(0 0 0 100%)"},{clipPath:"inset(0 0 0 0%)",duration:${d},ease:"power3.inOut"},${start});`:s.transition==="zoom"?`tl.fromTo("${cls}",{scale:1.12},{scale:1,duration:${d},ease:"power3.out"},${start});`:"";return `tl.set("${cls}",{opacity:1},${start});tl.fromTo("${shell}",{opacity:0,${shellMotion}},{opacity:1,x:0,y:0,duration:${d},ease:"power3.out"},${start});tl.fromTo("${particles}",{y:24,opacity:.15},{y:-45,opacity:.9,stagger:.06,duration:${s.durationSeconds*.72},ease:"sine.inOut"},${start});${transition}${motion}`}).join("")}window.__timelines.main=tl;tl.seek(0);</script></body></html>`;
  const output = join(directory, "compositions", `${format}.html`);
    template = template.replace(`data-fps="30">${scenes}`, `data-fps="30">${generatedVideoTracks}${scenes}`);
    template = template.replace(`<audio class="clip" data-start="0" data-duration="${total}" data-volume="1" src="../audio/narration.wav">`, `<audio id="narration" class="clip" data-start="0" data-duration="${total}" data-volume="1" src="audio/narration.wav">`);
    template = template.replace(`<audio class="clip" data-start="0" data-duration="${total}" data-volume="0.13" src="../audio/music-bed.wav">`, `<audio id="music-bed" class="clip" data-start="0" data-duration="${total}" data-volume="0.13" src="audio/music-bed.wav">`);
    template = template.replace('const tl=gsap.timeline({paused:true});', `const tl=gsap.timeline({paused:true});${generatedVideoMotion}`);
    for (const scene of storyboard.scenes.filter((item) => item.visualMode === "generated-video" && generatedByScene.has(item.id))) {
      const selector = `.scene-${esc(scene.id)} .particle`;
      const particleTween = `tl.fromTo("${selector}",{y:24,opacity:.15},{y:-45,opacity:.9,stagger:.06,duration:${scene.durationSeconds * 0.72},ease:"sine.inOut"},${scene.startSeconds});`;
      template = template.replace(particleTween, "");
    }
    template = template.replace("</style></head>", ".scene-shell.mode-source-image.copy-right{margin-left:58%;margin-right:0;width:38%;max-width:38%}.scene-shell.mode-source-image.copy-left{margin-left:0;margin-right:58%;width:38%;max-width:38%}.generated-video-frame{position:absolute;inset:-4%;z-index:0;overflow:hidden;pointer-events:none}.generated-video-clip{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}.scene.mode-generated-video{z-index:1;background:transparent!important}</style></head>");
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, template);
  return { file: relative(directory, output), ...profile };
}

export async function mediaJob(id) {
  const directory = projectDirectory(id);
  const project = await readProject(id);
  if (project.approvedRevision !== project.storyboardRevision) throw new Error("Approve the current storyboard revision before generating media.");
  const storyboard = JSON.parse(await readFile(join(directory, "storyboard.json"), "utf8"));
  const audioDir = join(directory, "audio");
  const jobsDir = join(directory, "jobs");
  await mkdir(audioDir, { recursive: true });
  await mkdir(jobsDir, { recursive: true });
  const log = join(jobsDir, "media.log");
  const append = async (text) => writeFile(log, text, { flag: "a" });
  await writeFile(log, `Media job started ${new Date().toISOString()}\n`);
  const configuredSpeed = Number(process.env.KOKORO_SPEED || "1.0");
  const baseSpeed = Number.isFinite(configuredSpeed) && configuredSpeed > 0 ? configuredSpeed : 1;
  const rawAudioInputs = [];
  const speechDurations = [];
  for (const [index, scene] of storyboard.scenes.entries()) {
    const current = await readProject(id);
    await persist(current, "media", "running", `Generating narration for scene ${index + 1} of ${storyboard.scenes.length}.`, { completed: index, total: storyboard.scenes.length });
    const output = join(audioDir, `scene-${String(index + 1).padStart(2, "0")}-raw.wav`);
    rawAudioInputs.push(output);
    let speechDuration = await synthesizeScene(scene, output, baseSpeed, (chunk) => { void append(chunk); });
    const retrySpeed = getNarrationRetrySpeed(baseSpeed, speechDuration, scene.durationSeconds);
    if (retrySpeed !== null && speechDuration > scene.durationSeconds) {
      await append(`Scene ${index + 1} narration was ${speechDuration.toFixed(3)}s for a ${scene.durationSeconds}s scene; retrying once at speed ${retrySpeed}.\n`);
      const retryProject = await readProject(id);
      await persist(retryProject, "media", "running", `Scene ${index + 1} is a little long; retrying once with slightly faster narration.`, { completed: index, total: storyboard.scenes.length });
      speechDuration = await synthesizeScene(scene, output, retrySpeed, (chunk) => { void append(chunk); });
      await append(`Scene ${index + 1} retry duration: ${speechDuration.toFixed(3)}s.\n`);
    }
    if (!Number.isFinite(speechDuration) || speechDuration <= 0) throw new Error(`Scene ${index + 1} narration has an invalid audio duration.`);
    speechDurations.push(speechDuration);
  }
  const alignmentProject = await readProject(id);
  await persist(alignmentProject, "media", "running", "Aligning narration, scene visuals, captions, and music to one frame-based timeline.", { completed: storyboard.scenes.length, total: storyboard.scenes.length });
  const alignedStoryboard = alignStoryboardToNarration(storyboard, speechDurations);
  const timelinePath = join(audioDir, "timeline.json");
  const timeline = { revision: project.approvedRevision, generatedAt: new Date().toISOString(), storyboard: alignedStoryboard };
  const audioInputs = [];
  for (const [index, scene] of alignedStoryboard.scenes.entries()) {
    const output = join(audioDir, `scene-${String(index + 1).padStart(2, "0")}.wav`);
    await run("ffmpeg", [
      "-hide_banner", "-y", "-i", rawAudioInputs[index],
      "-af", `atempo=${scene.narrationTempo},apad=whole_dur=${scene.durationSeconds},atrim=duration=${scene.durationSeconds},asetpts=PTS-STARTPTS`,
      "-c:a", "pcm_s16le", output,
    ], projectRoot, (chunk) => { void append(chunk); });
    const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output], projectRoot);
    const fittedDuration = Number(probe.trim());
    if (!Number.isFinite(fittedDuration) || Math.abs(fittedDuration - scene.durationSeconds) > 0.04) {
      throw new Error(`Scene ${index + 1} audio is ${fittedDuration}s but its aligned visual is ${scene.durationSeconds}s.`);
    }
    audioInputs.push(output);
    await append(`Aligned scene ${index + 1}: start=${scene.startSeconds}s, duration=${scene.durationSeconds}s, speech=${speechDurations[index].toFixed(3)}s, tempo=${scene.narrationTempo}x.\n`);
  }
  const filterParts = alignedStoryboard.scenes.map((scene, index) => `[${index}:a]atrim=duration=${scene.durationSeconds},asetpts=PTS-STARTPTS[a${index}]`);
  filterParts.push(`${alignedStoryboard.scenes.map((_, index) => `[a${index}]`).join("")}concat=n=${alignedStoryboard.scenes.length}:v=0:a=1[out]`);
  const narrationPath = join(audioDir, "narration.wav");
  await run("ffmpeg", ["-hide_banner", "-y", ...audioInputs.flatMap((file) => ["-i", file]), "-filter_complex", filterParts.join(";"), "-map", "[out]", "-c:a", "pcm_s16le", narrationPath], projectRoot, (chunk) => { void append(chunk); });
  const whisperBase = join(audioDir, "captions");
  await run(whisperCli, ["-m", whisperModel, "-f", narrationPath, "-osrt", "-ovtt", "-oj", "-of", whisperBase, "-np", "-t", process.env.WHISPER_THREADS || "4"], projectRoot, (chunk) => { void append(chunk); });
  const srtPath = `${whisperBase}.srt`;
  const vttPath = `${whisperBase}.vtt`;
  await stat(srtPath);
  const musicPath = join(audioDir, "music-bed.wav");
  const duration = alignedStoryboard.totalDurationSeconds;
  await run("ffmpeg", [
    "-hide_banner", "-y",
    "-f", "lavfi", "-i", `sine=frequency=110:sample_rate=24000:duration=${duration}`,
    "-f", "lavfi", "-i", `sine=frequency=164.81:sample_rate=24000:duration=${duration}`,
    "-f", "lavfi", "-i", `sine=frequency=220:sample_rate=24000:duration=${duration}`,
    "-filter_complex", `[0:a]volume=0.10[a0];[1:a]volume=0.045[a1];[2:a]volume=0.02[a2];[a0][a1][a2]amix=inputs=3:normalize=0,afade=t=in:st=0:d=1,afade=t=out:st=${Math.max(0, duration - 2)}:d=2[out]`,
    "-map", "[out]", "-c:a", "pcm_s16le", musicPath,
  ], projectRoot, (chunk) => { void append(chunk); });
  const latest = await readProject(id);
  if (latest.approvedRevision !== latest.storyboardRevision) throw new Error("Storyboard changed while media was being generated; approve the new revision and retry.");
  await writeFile(timelinePath, `${JSON.stringify(timeline, null, 2)}\n`);
  const timelineMessage = alignedStoryboard.narrationTimeline.adjusted
    ? `Scene timing was aligned to narration; final runtime is ${duration.toFixed(2)} seconds.`
    : "Original scene timings matched narration; the voice, captions, and soundtrack share one timeline.";
  latest.stages.media = stageState("complete", `Narration, timed captions, and an original ambient bed are ready. ${timelineMessage}`, {
    narration: relative(directory, narrationPath),
    srt: relative(directory, srtPath),
    vtt: relative(directory, vttPath),
    music: relative(directory, musicPath),
    timeline: relative(directory, timelinePath),
    originalDurationSeconds: alignedStoryboard.narrationTimeline.originalDurationSeconds,
    alignedDurationSeconds: duration,
    adjustedScenes: alignedStoryboard.scenes.filter((scene, index) => Math.abs(scene.durationSeconds - storyboard.scenes[index].durationSeconds) > 0.001).map((scene) => scene.id),
  });
  const generatedSceneCount = alignedStoryboard.scenes.filter((scene) => scene.visualMode === "generated-video").length;
  latest.approvedGeneratedSceneIds = [];
  latest.stages.footage = generatedSceneCount
    ? stageState("ready", `${generatedSceneCount} AI-generated scene clip${generatedSceneCount === 1 ? " is" : "s are"} requested. Generate them and review before rendering.`)
    : stageState("skipped", "No AI-generated video scenes were selected; the approved graphics and source images will be used.");
  latest.stages.render = stageState(generatedSceneCount ? "waiting" : "ready", generatedSceneCount ? "Waiting for generated clips to be reviewed." : "Media is ready. Render the selected aspect ratios.");
  latest.activeStage = generatedSceneCount ? "footage" : "render";
  latest.status = "ready";
  await saveProject(latest);
}

export async function generateClipsJob(id) {
  const directory = projectDirectory(id);
  const project = await readProject(id);
  if (project.approvedRevision !== project.storyboardRevision || project.stages.approval.status !== "complete") {
    throw new Error("Approve the current storyboard revision before generating AI footage.");
  }
  if (project.stages.media.status !== "complete") throw new Error("Prepare narration and captions before generating AI footage.");
  const approvedStoryboard = JSON.parse(await readFile(join(directory, "storyboard.json"), "utf8"));
  const timeline = JSON.parse(await readFile(join(directory, "audio", "timeline.json"), "utf8").catch(() => "null"));
  const storyboard = timeline?.revision === project.approvedRevision && timeline.storyboard?.scenes?.length === approvedStoryboard.scenes.length
    ? timeline.storyboard
    : approvedStoryboard;
  const scenes = storyboard.scenes.filter((scene) => scene.visualMode === "generated-video");
  if (!scenes.length) {
    project.stages.footage = stageState("skipped", "No AI-generated video scenes were selected.");
    project.approvedGeneratedSceneIds = [];
    project.activeStage = "render";
    project.status = "ready";
    await saveProject(project);
    return;
  }
  project.activeStage = "footage";
  project.status = "running";
  project.stages.footage = stageState("running", `Preparing ${scenes.length} approved scene prompt${scenes.length === 1 ? "" : "s"} for ComfyUI.`, { completed: 0, total: scenes.length });
  await saveProject(project);

  const capture = JSON.parse(await readFile(join(directory, "capture", "extracted", "site-content.json"), "utf8").catch(() => "{}"));
  const approvedAssetIds = new Set(project.selectedAssetIds || []);
  const capturedAssets = new Map((capture.assets || []).map((asset) => [asset.assetId, asset]));
  const outputDirectory = join(directory, "assets", "generated");
  await mkdir(outputDirectory, { recursive: true });
  const keyframeDirectory = join(outputDirectory, "keyframes");
  await mkdir(keyframeDirectory, { recursive: true });
  const format = project.brief.formats?.[0] || "landscape";
  const clips = [];
  let progressChain = Promise.resolve();
  let logChain = Promise.resolve();
  const logPath = join(directory, "jobs", "comfy.log");
  await mkdir(dirname(logPath), { recursive: true });
  await writeFile(logPath, `ComfyUI clip generation started ${new Date().toISOString()}\n`);
  const appendLog = (event) => {
    logChain = logChain.then(() => writeFile(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, { flag: "a" }));
    return logChain;
  };
  const ollama = getOllamaConfig();
  const imageCapability = await getComfyImageGenerationCapability();
  await appendLog({ type: "image_generation_capability", ...imageCapability });

  for (const [index, scene] of scenes.entries()) {
    const currentProject = await readProject(id);
    if (currentProject.approvedRevision !== currentProject.storyboardRevision) {
      throw new Error("The approved storyboard changed while clips were generating; review and retry the new revision.");
    }
    const settings = getWanVideoSettings(scene.durationSeconds, format);
    const sceneCandidates = (scene.generationStrategy === "text-to-video" ? [] : scene.assetIds || [])
      .filter((candidate) => approvedAssetIds.has(candidate))
      .map((candidate) => capturedAssets.get(candidate))
      .filter(Boolean);
    const matchedAsset = rankSceneAssets(scene, sceneCandidates, capture.pages || [])[0];
    const assetId = matchedAsset?.asset.assetId;
    let referenceImagePath = "";
    let referenceAsset = null;
    if (assetId) {
      const asset = capturedAssets.get(assetId);
      if (asset && /^img-[a-f0-9]{16}$/.test(asset.assetId || "")
        && /^capture\/assets\/images\/img-[a-f0-9]{16}\.(?:jpg|png|webp|avif)$/.test(asset.localPath || "")
        && Number(asset.sizeBytes) <= 5 * 1024 * 1024) {
        const candidatePath = join(directory, asset.localPath);
        const [projectRealPath, assetRealPath, assetInfo] = await Promise.all([realpath(directory), realpath(candidatePath), stat(candidatePath)]);
        if (assetRealPath.startsWith(`${projectRealPath}${sep}`) && assetInfo.isFile()) {
          referenceImagePath = assetRealPath;
          referenceAsset = asset;
        }
      }
    }
    const seedBase = createHash("sha256").update(`${id}:${project.approvedRevision}:${scene.id}`).digest().readUInt32LE(0);
    let generatedKeyframe = false;
    let keyframePath = "";
    let keyframePromptId = null;
    if (!referenceImagePath && imageCapability.available && scene.generationStrategy !== "text-to-video") {
      const keyframeFilename = `${scene.id}-r${project.approvedRevision}-${randomUUID().slice(0, 8)}.png`;
      const candidateKeyframePath = join(keyframeDirectory, keyframeFilename);
      const imagePrompt = buildSceneImagePrompt(scene, { evidencePages: capture.pages || [] });
      await appendLog({ sceneId: scene.id, type: "keyframe_generation_started", modelFamily: imageCapability.family, checkpointName: imageCapability.checkpointName, prompt: imagePrompt });
      try {
        const keyframe = await generateComfyImage({
          prompt: imagePrompt,
          checkpointName: imageCapability.checkpointName,
          format,
          seed: seedBase % 0x7fffffff,
          filenamePrefix: `video-factory/${id}/keyframes/${scene.id}`,
          outputPath: candidateKeyframePath,
          onDiagnostic: (event) => { void appendLog({ sceneId: scene.id, ...event }); },
          onProgress: (event) => { void appendLog({ sceneId: scene.id, type: "image_generation_progress", ...event }); },
        });
        generatedKeyframe = true;
        keyframePath = candidateKeyframePath;
        keyframePromptId = keyframe.promptId;
        referenceImagePath = keyframePath;
        await appendLog({ sceneId: scene.id, type: "keyframe_generation_complete", path: relative(directory, keyframePath), promptId: keyframePromptId, modelFamily: keyframe.family, checkpointName: keyframe.checkpointName, width: keyframe.output.width, height: keyframe.output.height, sizeBytes: keyframe.output.sizeBytes });
      } catch (error) {
        await appendLog({ sceneId: scene.id, type: "keyframe_generation_failed_using_t2v", reason: error.message });
        referenceImagePath = "";
      }
    } else if (!referenceImagePath && !imageCapability.available && scene.generationStrategy !== "text-to-video") {
      await appendLog({ sceneId: scene.id, type: "keyframe_generation_unavailable_using_t2v", reason: imageCapability.reason });
    }
    const visualPrompt = buildSceneVideoPrompt(scene, { evidencePages: capture.pages || [], referenceAsset, generatedKeyframe });
    if ((scene.assetIds || []).length && !referenceAsset) {
      await appendLog({ sceneId: scene.id, type: "reference_image_rejected", reason: `The scene-listed image is not relevant to the scene or is not approved/available; using ${generatedKeyframe ? "the generated keyframe with image-to-video" : "text-to-video"} instead.`, requestedAssetIds: scene.assetIds });
    }
    const generationMode = referenceAsset || generatedKeyframe ? "image-to-video" : "text-to-video";
    await appendLog({ sceneId: scene.id, type: "scene_plan", mode: generationMode, generationStrategy: scene.generationStrategy || "auto", generatedKeyframe: generatedKeyframe ? relative(directory, keyframePath) : null, selectedImage: referenceAsset ? { assetId: referenceAsset.assetId, url: referenceAsset.url, alt: referenceAsset.alt, pageTitle: referenceAsset.pageTitle, localPath: referenceAsset.localPath } : null, prompt: visualPrompt });
    let generated;
    let outputPath;
    let prompt = visualPrompt;
    let visualRelevance = { status: "unavailable", reason: "No visual assessment was completed." };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const filename = `${scene.id}-r${project.approvedRevision}-${randomUUID().slice(0, 8)}.mp4`;
      outputPath = join(outputDirectory, filename);
      prompt = buildSceneVideoPrompt(scene, { evidencePages: capture.pages || [], referenceAsset, generatedKeyframe, retry: attempt > 0 });
      if (attempt > 0) await appendLog({ sceneId: scene.id, type: "relevance_retry", attempt: attempt + 1, reason: visualRelevance.reason, score: visualRelevance.score });
      generated = await generateWanVideoClip({
        prompt,
        referenceImagePath,
        referenceImageMimeType: referenceAsset?.mimeType,
        durationSeconds: scene.durationSeconds,
        format,
        seed: (seedBase + attempt) % 0x7fffffff,
        filenamePrefix: `video-factory/${id}/${scene.id}`,
        outputPath,
        onDiagnostic: (event) => { void appendLog({ sceneId: scene.id, ...event }); },
        onProgress: (event) => {
          void appendLog({ sceneId: scene.id, type: "generation_progress", ...event });
          const fraction = Number.isFinite(event.value) && Number.isFinite(event.max) && event.max > 0 ? Math.max(0, Math.min(1, event.value / event.max)) : 0;
          const message = event.message || `Generating AI scene ${index + 1} of ${scenes.length}${Number.isFinite(event.value) && Number.isFinite(event.max) ? ` · step ${event.value}/${event.max}` : ""}.`;
          progressChain = progressChain.then(async () => {
            const current = await readProject(id);
            if (current.stages.footage.status !== "running" || current.approvedRevision !== current.storyboardRevision) return;
            current.activeStage = "footage";
            current.status = "running";
            current.stages.footage = stageState("running", message, { completed: index + fraction, total: scenes.length, currentSceneId: scene.id });
            await saveProject(current);
          });
        },
      });
      await progressChain;
      let motionCheck;
      try {
        motionCheck = await measureVideoMotion(outputPath);
        const frames = await extractReviewFrames(outputPath, generated.output.durationSeconds);
        visualRelevance = await evaluateVisualRelevance({ scene, prompt, frames, baseUrl: ollama.baseUrl, model: ollama.model, timeoutMs: 120_000 });
      } catch (error) {
        visualRelevance = { status: "unavailable", reason: error.message };
        motionCheck ||= { status: "unavailable", reason: error.message };
      }
      visualRelevance.motionCheck = motionCheck || { status: "unavailable", reason: "Motion could not be measured." };
      if (visualRelevance.status !== "evaluated" || visualRelevance.motionCheck.status !== "passed") {
        visualRelevance.relevant = false;
        visualRelevance.reason = `${visualRelevance.reason || "Vision relevance review unavailable."} Motion QA: ${visualRelevance.motionCheck.reason || visualRelevance.motionCheck.status}`.slice(0, 1800);
      }
      await appendLog({ sceneId: scene.id, type: "visual_relevance", attempt: attempt + 1, assessment: visualRelevance });
      if (attempt === 0 && (visualRelevance.status === "evaluated" && (!visualRelevance.relevant || visualRelevance.score < 0.65) || visualRelevance.motionCheck.status === "failed")) {
        await rm(outputPath, { force: true });
        continue;
      }
      break;
    }
    await logChain;
    const probe = JSON.parse(await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-show_entries", "stream=codec_type,codec_name,width,height", "-of", "json", outputPath], projectRoot));
    const video = probe.streams?.find((stream) => stream.codec_type === "video");
    const audio = probe.streams?.find((stream) => stream.codec_type === "audio");
    const info = await stat(outputPath);
    if (!video || video.codec_name !== "h264" || audio || video.width !== settings.width || video.height !== settings.height || info.size <= 1024) {
      throw new Error(`Generated scene ${index + 1} failed media validation (expected silent ${settings.width}x${settings.height} H.264 MP4).`);
    }
    clips.push({
      sceneId: scene.id,
      revision: project.approvedRevision,
      path: relative(directory, outputPath),
      width: video.width,
      height: video.height,
      durationSeconds: Number(probe.format?.duration || generated.output.durationSeconds),
      frameCount: generated.output.frameCount,
      fps: generated.output.fps,
      playbackRate: settings.playbackRate,
      seed: generated.output.seed,
      sizeBytes: info.size,
      sourceAssetId: referenceAsset?.assetId || null,
      sourceUrl: referenceAsset?.url || null,
      keyframePath: keyframePath ? relative(directory, keyframePath) : null,
      keyframePromptId,
      generationStrategy: generatedKeyframe ? "generated-keyframe-to-video" : generationMode,
      prompt: prompt,
      mode: generated.mode,
      comfyPromptId: generated.promptId,
      visualRelevance,
    });
    await appendLog({ sceneId: scene.id, type: "scene_video_output", outputPath: relative(directory, outputPath), durationSeconds: Number(probe.format?.duration || generated.output.durationSeconds), sizeBytes: info.size, mode: generated.mode, visualRelevance });
    const latest = await readProject(id);
    latest.stages.footage = stageState("running", `Generated scene ${index + 1} of ${scenes.length}.`, { completed: index + 1, total: scenes.length, clips: [...clips] });
    latest.activeStage = "footage";
    latest.status = "running";
    await saveProject(latest);
  }

  const latest = await readProject(id);
  if (latest.approvedRevision !== latest.storyboardRevision) throw new Error("The storyboard changed before clip review; approve the new revision and regenerate its footage.");
  await writeFile(join(outputDirectory, "manifest.json"), `${JSON.stringify({ revision: project.approvedRevision, generatedAt: new Date().toISOString(), videoModel: "Wan 2.2 TI2V 5B", imageModel: imageCapability.available ? { family: imageCapability.family, checkpointName: imageCapability.checkpointName } : null, clips }, null, 2)}\n`);
  latest.approvedGeneratedSceneIds = [];
  latest.stages.footage = stageState("needs_review", `Generated ${clips.length} AI clip${clips.length === 1 ? "" : "s"}. Review and approve clips before final rendering.`, { revision: project.approvedRevision, clips });
  latest.stages.render = stageState("waiting", "Review generated clips before rendering the selected formats.");
  latest.activeStage = "footage";
  latest.status = "needs_review";
  await saveProject(latest);
}

export async function renderJob(id) {
  const directory = projectDirectory(id);
  const project = await readProject(id);
  if (project.approvedRevision !== project.storyboardRevision) throw new Error("Approve the current storyboard revision before rendering.");
  if (project.stages.media.status !== "complete") throw new Error("Generate narration and captions before rendering.");
  const savedStoryboard = JSON.parse(await readFile(join(directory, "storyboard.json"), "utf8"));
  const generatedSceneIds = savedStoryboard.scenes.filter((scene) => scene.visualMode === "generated-video").map((scene) => scene.id);
  let generatedVideos = [];
  if (generatedSceneIds.length) {
    if (project.stages.footage.status !== "complete" || project.approvedGeneratedRevision !== project.approvedRevision) {
      throw new Error("Review and approve generated clips for this storyboard revision before rendering.");
    }
    const manifest = JSON.parse(await readFile(join(directory, "assets", "generated", "manifest.json"), "utf8"));
    if (manifest.revision !== project.approvedRevision) throw new Error("The generated clip manifest is stale; regenerate clips for the approved storyboard revision.");
    const failedClips = (manifest.clips || []).filter((clip) => generatedSceneIds.includes(clip.sceneId) && !passesVisualQualityGate(clip));
    if (failedClips.length) throw new Error(`Cannot render failed or unassessed AI footage. Regenerate or revise: ${failedClips.map((clip) => clip.sceneId).join(", ")}.`);
    const approvedIds = new Set(project.approvedGeneratedSceneIds || []);
    const generatedDirectory = await realpath(join(directory, "assets", "generated"));
    for (const clip of manifest.clips || []) {
      if (!approvedIds.has(clip.sceneId) || !generatedSceneIds.includes(clip.sceneId)) continue;
      if (!new RegExp(`^assets/generated/${clip.sceneId}-r${project.approvedRevision}-[a-f0-9]{8}\\.mp4$`).test(clip.path || "")) continue;
      const file = await realpath(join(directory, clip.path));
      if (!file.startsWith(`${generatedDirectory}${sep}`)) continue;
      const info = await stat(file);
      if (!info.isFile() || info.size > 200 * 1024 * 1024) continue;
      generatedVideos.push({ ...clip, relativePath: relative(directory, file) });
    }
    const approvedClipSceneIds = new Set(generatedVideos.map((clip) => clip.sceneId));
    const missingApprovedClips = generatedSceneIds.filter((sceneId) => !approvedClipSceneIds.has(sceneId));
    if (missingApprovedClips.length) {
      throw new Error(`Cannot render: review and approve a relevant generated clip for every generated-video scene. Missing: ${missingApprovedClips.join(", ")}.`);
    }
  }
  let storyboard = savedStoryboard;
  try {
    const timeline = JSON.parse(await readFile(join(directory, "audio", "timeline.json"), "utf8"));
    if (timeline.revision === project.approvedRevision && timeline.storyboard?.scenes?.length === savedStoryboard.scenes.length) storyboard = timeline.storyboard;
  } catch { /* Older projects without an aligned timeline retain their approved storyboard timing. */ }
  const renders = join(directory, "renders");
  const jobsDir = join(directory, "jobs");
  await mkdir(renders, { recursive: true });
  await mkdir(jobsDir, { recursive: true });
  const log = join(jobsDir, "render.log");
  const append = async (text) => writeFile(log, text, { flag: "a" });
  await writeFile(log, `Render job started ${new Date().toISOString()}\n`);
  const outputs = [];
  for (const [index, format] of project.brief.formats.entries()) {
    const current = await readProject(id);
    await persist(current, "render", "running", `Rendering ${format} (${index + 1} of ${project.brief.formats.length}).`, { completed: index, total: project.brief.formats.length });
    let capturedAssets = [];
    try {
      const captureManifest = JSON.parse(await readFile(join(directory, "capture", "extracted", "site-content.json"), "utf8"));
      const selectedAssetIds = new Set(project.selectedAssetIds || []);
      capturedAssets = (captureManifest.assets || []).filter((asset) => {
        return selectedAssetIds.has(asset.assetId)
          && /^img-[a-f0-9]{16}$/.test(asset.assetId || "")
          && /^capture\/assets\/images\/img-[a-f0-9]{16}\.(?:jpg|png|webp|avif)$/.test(asset.localPath || "")
          && asset.sizeBytes <= 5 * 1024 * 1024;
      }).map((asset) => ({
        ...asset,
        relativePath: asset.localPath,
      }));
    } catch { /* Older projects or missing manifests use motion-graphic scenes only. */ }
    const composition = await writeComposition(directory, { ...storyboard, projectName: project.name }, format, capturedAssets, generatedVideos);
    const baseFile = join(renders, `${id}-${format}-base.mp4`);
    const finalFile = join(renders, `${id}-${format}.mp4`);
    const npx = resolveNpx(["--yes", "hyperframes@0.10.18", "render", directory, "--composition", composition.file, "--output", baseFile, "--fps", "30", "--quality", "looks", "--workers", "1", "--no-browser-gpu"]);
    await run(npx.command, npx.args, projectRoot, (chunk) => { void append(chunk); });
    const srtPath = join(directory, "audio", "captions.srt");
    const escapedSubPath = srtPath.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
    const fontSize = format === "portrait" ? 30 : format === "square" ? 22 : 18;
    const marginV = format === "portrait" ? 145 : 48;
    const style = `FontName=DejaVu Sans,FontSize=${fontSize},PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BackColour=&H70000000,BorderStyle=3,Outline=3,Shadow=0,Alignment=2,MarginV=${marginV}`;
    await run("ffmpeg", ["-hide_banner", "-y", "-i", baseFile, "-vf", `subtitles='${escapedSubPath}':force_style='${style}'`, "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", finalFile], projectRoot, (chunk) => { void append(chunk); });
    const info = await stat(finalFile);
    const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-show_entries", "stream=codec_type,width,height", "-of", "json", finalFile], projectRoot, (chunk) => { void append(chunk); });
    const metadata = JSON.parse(probe);
    const videoStream = metadata.streams?.find((stream) => stream.codec_type === "video");
    const audioStream = metadata.streams?.find((stream) => stream.codec_type === "audio");
    const actualDuration = Number(metadata.format?.duration);
    if (!videoStream || !audioStream || videoStream.width !== composition.width || videoStream.height !== composition.height || Math.abs(actualDuration - storyboard.totalDurationSeconds) > 0.15) {
      throw new Error(`Quality check failed for ${format}: expected ${composition.width}x${composition.height} with audio and ${storyboard.totalDurationSeconds}s; received ${videoStream?.width}x${videoStream?.height}, audio=${Boolean(audioStream)}, duration=${actualDuration}.`);
    }
    outputs.push({ format, path: relative(directory, finalFile), sizeBytes: info.size, width: videoStream.width, height: videoStream.height, durationSeconds: actualDuration, hasAudio: true });
  }
  const manifest = { revision: project.approvedRevision, generatedAt: new Date().toISOString(), audio: "Local Kokoro narration, Whisper captions, and original synthesized ambient bed.", outputs };
  await writeFile(join(directory, "outputs.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const latest = await readProject(id);
  latest.stages.render = stageState("complete", `Rendered ${outputs.length} video format${outputs.length === 1 ? "" : "s"}.`, { outputs });
  latest.stages.quality = stageState("complete", "Output files exist and pass duration, dimensions, and audio-stream checks.");
  latest.stages.export = stageState("complete", "Preview and download your generated video files.", { outputs });
  latest.activeStage = "export";
  latest.outputs = outputs;
  latest.status = "complete";
  await saveProject(latest);
}

export async function fullPipelineJob(id) {
  const project = await readProject(id);
  if (project.stages.media.status !== "complete") await mediaJob(id);
  const afterMedia = await readProject(id);
  const storyboard = JSON.parse(await readFile(join(projectDirectory(id), "storyboard.json"), "utf8"));
  const requiresGeneratedClips = storyboard.scenes.some((scene) => scene.visualMode === "generated-video");
  if (requiresGeneratedClips && afterMedia.stages.footage.status !== "complete") {
    if (afterMedia.stages.footage.status !== "needs_review") await generateClipsJob(id);
    return;
  }
  await renderJob(id);
}

async function main() {
  const [action, id] = process.argv.slice(2);
  if (!id || !["media", "render", "pipeline", "clips"].includes(action)) throw new Error("Usage: node project-pipeline.mjs <media|render|pipeline|clips> <project-id>");
  try {
    if (action === "media") await mediaJob(id);
    else if (action === "render") await renderJob(id);
    else if (action === "clips") await generateClipsJob(id);
    else await fullPipelineJob(id);
  } catch (error) {
    const project = await readProject(id).catch(() => null);
    if (project) {
      const stage = action === "media" ? "media" : action === "clips" ? "footage" : action === "pipeline" && project.stages.media.status !== "complete" ? "media" : project.activeStage === "footage" ? "footage" : "render";
      const needsStoryboardReview = project.approvedRevision === null && project.stages.storyboard.status === "needs_review";
      project.activeStage = needsStoryboardReview ? "storyboard" : stage;
      project.status = needsStoryboardReview ? "needs_review" : "failed";
      const previousStage = project.stages[stage];
      project.stages[stage] = stageState("failed", error.message, {
        ...(previousStage?.failedSceneId ? { failedSceneId: previousStage.failedSceneId } : {}),
        ...(Number.isFinite(previousStage?.speechDurationSeconds) ? { speechDurationSeconds: previousStage.speechDurationSeconds } : {}),
        ...(Number.isFinite(previousStage?.sceneDurationSeconds) ? { sceneDurationSeconds: previousStage.sceneDurationSeconds } : {}),
      });
      await saveProject(project).catch(() => {});
    }
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
