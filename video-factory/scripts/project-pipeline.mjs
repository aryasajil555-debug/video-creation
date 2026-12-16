#!/usr/bin/env node
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

export async function writeComposition(directory, storyboard, format) {
  const profiles = {
    landscape: { width: 1920, height: 1080, fontSize: 78, labelSize: 14, padding: 120, columns: "1fr 0.9fr" },
    portrait: { width: 1080, height: 1920, fontSize: 76, labelSize: 20, padding: 72, columns: "1fr" },
    square: { width: 1080, height: 1080, fontSize: 64, labelSize: 16, padding: 76, columns: "1fr" },
  };
  const profile = profiles[format];
  if (!profile) throw new Error(`Unsupported video format: ${format}`);
  const total = storyboard.totalDurationSeconds;
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const scenes = storyboard.scenes.map((scene) => `
    <section class="clip scene scene-${esc(scene.id)}" data-start="${scene.startSeconds}" data-duration="${scene.durationSeconds}" data-track-index="${scene.id.replace(/\D/g, "")}">
      <div class="scene-shell">
        <p class="eyebrow">${String(Number(scene.id.replace(/\D/g, ""))).padStart(2, "0")} / ${esc(scene.title)}</p>
        <h1>${esc(scene.onScreen).replace(/\r?\n/g, "<br>")}</h1>
        <div class="scene-bottom"><span>${esc(storyboard.projectName || "VIDEO STORY")}</span><span>${String(Number(scene.id.replace(/\D/g, ""))).padStart(2, "0")} / ${String(storyboard.scenes.length).padStart(2, "0")}</span></div>
      </div>
    </section>`).join("\n");
  const template = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=${profile.width},height=${profile.height}"><script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script><style>
    *{box-sizing:border-box}html,body{width:${profile.width}px;height:${profile.height}px;margin:0;overflow:hidden;background:#0b1730;color:#fff;font-family:Inter,Arial,sans-serif}#root{position:relative;width:${profile.width}px;height:${profile.height}px;overflow:hidden;background:#0b1730}.scene{position:absolute;inset:0;width:${profile.width}px;height:${profile.height}px;padding:${profile.padding}px;overflow:hidden;background:radial-gradient(ellipse at 82% 17%,#2c58a644,transparent 42%),linear-gradient(140deg,#08152c,#10264a 62%,#09162d)}.scene:before{content:"";position:absolute;inset:0;background:linear-gradient(120deg,transparent 0 46%,#ffffff08 46.1% 46.4%,transparent 46.5%),radial-gradient(circle at 16% 86%,#1d4b8c2b,transparent 32%);pointer-events:none}.scene:after{content:"";position:absolute;right:${format === "landscape" ? "-130px" : "-220px"};top:50%;width:${format === "landscape" ? "520px" : "620px"};height:${format === "landscape" ? "520px" : "620px"};border:1px solid #9db8ed22;border-radius:50%;box-shadow:0 0 0 42px #9db8ed09,0 0 0 92px #9db8ed07,0 0 0 150px #9db8ed05;transform:translateY(-50%);pointer-events:none}.scene-shell{position:relative;z-index:1;display:flex;flex-direction:column;justify-content:center;min-height:100%;padding-bottom:170px}.eyebrow{margin:0 0 32px;color:#9ebcff;font:500 ${profile.labelSize}px ui-monospace,monospace;letter-spacing:.14em;text-transform:uppercase}.scene h1{max-width:${format === "landscape" ? 1050 : 900}px;margin:0;color:#fff;font-size:${profile.fontSize}px;line-height:1.04;font-weight:650;letter-spacing:-.055em}.scene-bottom{position:absolute;right:0;bottom:0;left:0;display:flex;justify-content:space-between;padding-top:18px;border-top:1px solid #ffffff25;color:#a8b8d2;font:12px ui-monospace,monospace;letter-spacing:.13em}.scene:nth-of-type(even){background:radial-gradient(ellipse at 16% 14%,#426dc13d,transparent 38%),linear-gradient(140deg,#0c1a34,#162e56 63%,#09162d)}
  </style></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="${total}" data-width="${profile.width}" data-height="${profile.height}" data-fps="30">${scenes}<audio class="clip" data-start="0" data-duration="${total}" data-volume="1" src="../audio/narration.wav"></audio><audio class="clip" data-start="0" data-duration="${total}" data-volume="0.13" src="../audio/music-bed.wav"></audio></div><script>window.__timelines=window.__timelines||{};const tl=gsap.timeline({paused:true});${storyboard.scenes.map((scene) => `tl.fromTo(".scene-${esc(scene.id)} .scene-shell",{opacity:0,y:24},{opacity:1,y:0,duration:.65,ease:"power3.out"},${scene.startSeconds});`).join("")}window.__timelines.main=tl;tl.seek(0);</script></body></html>`;
  const output = join(directory, "compositions", `${format}.html`);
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
  latest.stages.render = stageState("ready", "Media is ready. Render the selected aspect ratios.");
  latest.activeStage = "render";
  latest.status = "ready";
  await saveProject(latest);
}

export async function renderJob(id) {
  const directory = projectDirectory(id);
  const project = await readProject(id);
  if (project.approvedRevision !== project.storyboardRevision) throw new Error("Approve the current storyboard revision before rendering.");
  if (project.stages.media.status !== "complete") throw new Error("Generate narration and captions before rendering.");
  const savedStoryboard = JSON.parse(await readFile(join(directory, "storyboard.json"), "utf8"));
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
    const composition = await writeComposition(directory, { ...storyboard, projectName: project.name }, format);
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
  await renderJob(id);
}

async function main() {
  const [action, id] = process.argv.slice(2);
  if (!id || !["media", "render", "pipeline"].includes(action)) throw new Error("Usage: node project-pipeline.mjs <media|render|pipeline> <project-id>");
  try {
    if (action === "media") await mediaJob(id);
    else if (action === "render") await renderJob(id);
    else await fullPipelineJob(id);
  } catch (error) {
    const project = await readProject(id).catch(() => null);
    if (project) {
      const stage = action === "media" ? "media" : action === "pipeline" && project.stages.media.status !== "complete" ? "media" : "render";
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
