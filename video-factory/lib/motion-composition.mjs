import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const MOTIONS = new Set(["ken-burns-in", "ken-burns-out", "pan-left", "pan-right", "parallax", "draw-on", "kinetic-type", "orbit"]);
const LAYOUTS = new Set(["full-bleed", "split-left", "split-right", "editorial", "centered"]);
const TRANSITIONS = new Set(["cut", "push-left", "push-right", "zoom", "mask-reveal"]);
const GRAPHICS = new Set(["network", "timeline", "workflow", "radial", "bars", "orbit"]);

const DEFAULT_PALETTES = [
  { accent: "#ff4764", glow: "#5b2a6e", baseA: "#0c0811", baseB: "#180d1e" },
  { accent: "#7c83ff", glow: "#262c6b", baseA: "#080b16", baseB: "#131730" },
  { accent: "#4de2cb", glow: "#104c4e", baseA: "#071214", baseB: "#0f2225" },
  { accent: "#ffb86c", glow: "#522f1c", baseA: "#140b09", baseB: "#221310" },
];

export function sanitizeHexColor(value, fallback = "") {
  const raw = String(value || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(raw)) return raw.toLowerCase();
  const rgbMatch = raw.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i);
  if (rgbMatch) {
    const channels = rgbMatch.slice(1, 4).map((n) => Math.max(0, Math.min(255, Number(n))));
    return `#${channels.map((n) => n.toString(16).padStart(2, "0")).join("")}`;
  }
  return fallback;
}

function relativeLuminance(hex) {
  const clean = sanitizeHexColor(hex, "#000000").slice(1);
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function mixHex(hexA, hexB, weightB = 0.5) {
  const a = sanitizeHexColor(hexA, "#111118").slice(1);
  const b = sanitizeHexColor(hexB, "#ff4764").slice(1);
  const mix = [0, 2, 4].map((offset) => {
    const va = parseInt(a.slice(offset, offset + 2), 16);
    const vb = parseInt(b.slice(offset, offset + 2), 16);
    return Math.round(va * (1 - weightB) + vb * weightB).toString(16).padStart(2, "0");
  });
  return `#${mix.join("")}`;
}

export function resolveBrandTheme(brandStyle = null) {
  const rawAccent = sanitizeHexColor(brandStyle?.accentColor || brandStyle?.themeColor || "", "");
  const hasUsableAccent = Boolean(rawAccent) && relativeLuminance(rawAccent) > 0.08 && relativeLuminance(rawAccent) < 0.92;
  const primaryAccent = hasUsableAccent ? rawAccent : DEFAULT_PALETTES[0].accent;
  const rawFont = String(brandStyle?.fontFamily || "").replace(/["';{}<>\\]/g, "").trim().slice(0, 80);
  const fontStack = rawFont && /^[a-z0-9\s,-]+$/i.test(rawFont)
    ? `${rawFont}, Inter, system-ui, -apple-system, Arial, sans-serif`
    : "Inter, system-ui, -apple-system, Arial, sans-serif";
  const palettes = DEFAULT_PALETTES.map((preset, index) => index === 0 && hasUsableAccent
    ? {
        accent: primaryAccent,
        glow: mixHex("#0b0910", primaryAccent, 0.36),
        baseA: mixHex("#07060a", primaryAccent, 0.08),
        baseB: mixHex("#0e0c14", primaryAccent, 0.16),
      }
    : index === 1 && hasUsableAccent
      ? { ...preset, accent: mixHex(preset.accent, primaryAccent, 0.32) }
      : preset);
  return { primaryAccent, fontStack, palettes, hasBrandAccent: hasUsableAccent };
}

export function extractWhisperWordTimings(captionsData) {
  if (!captionsData || typeof captionsData !== "object") return [];
  const words = [];
  if (Array.isArray(captionsData.transcription)) {
    let current = null;
    for (const item of captionsData.transcription) {
      const tokens = Array.isArray(item.tokens) ? item.tokens : [];
      if (!tokens.length && typeof item.text === "string" && item.offsets) {
        const cleaned = item.text.trim();
        if (cleaned) {
          words.push({
            text: cleaned,
            startSeconds: Number(item.offsets.from || 0) / 1000,
            endSeconds: Number(item.offsets.to || 0) / 1000,
          });
        }
        continue;
      }
      for (const token of tokens) {
        const text = String(token.text || "");
        if (!text || /^\[.*\]$/.test(text.trim())) continue;
        const fromSec = Number(token.offsets?.from ?? 0) / 1000;
        const toSec = Number(token.offsets?.to ?? 0) / 1000;
        const startsNewWord = /^\s/.test(text) || !current;
        const cleanPiece = text.trim();
        if (!cleanPiece) continue;
        if (startsNewWord) {
          if (current) words.push(current);
          current = { text: cleanPiece, startSeconds: fromSec, endSeconds: Math.max(fromSec + 0.06, toSec) };
        } else {
          current.text += cleanPiece;
          current.endSeconds = Math.max(current.endSeconds, toSec);
        }
      }
    }
    if (current) words.push(current);
  } else if (Array.isArray(captionsData.segments)) {
    for (const segment of captionsData.segments) {
      for (const word of segment.words || []) {
        const cleaned = String(word.word || word.text || "").trim();
        if (cleaned) {
          words.push({
            text: cleaned,
            startSeconds: Number(word.start ?? 0),
            endSeconds: Number(word.end ?? word.start ?? 0),
          });
        }
      }
    }
  }
  return words.filter((entry) => entry.text && Number.isFinite(entry.startSeconds));
}

function buildSceneWordCues(scene, wordTokens, whisperWords) {
  const start = Number(scene.startSeconds || 0);
  const duration = Math.max(0.5, Number(scene.durationSeconds || 1));
  const speechSpan = Math.min(duration * 0.82, Math.max(0.45, Number(scene.narrationDurationSeconds || duration * 0.72) * 0.68));
  const sceneWindow = whisperWords.filter((w) => w.startSeconds >= start - 0.15 && w.startSeconds <= start + duration - 0.1);
  if (sceneWindow.length >= wordTokens.length && wordTokens.length > 0) {
    return wordTokens.map((_, idx) => {
      const mappedIndex = Math.min(sceneWindow.length - 1, Math.floor((idx / wordTokens.length) * sceneWindow.length));
      return Number(Math.max(start + 0.08, Math.min(start + duration - 0.35, sceneWindow[mappedIndex].startSeconds)).toFixed(3));
    });
  }
  const lead = Math.min(0.24, duration * 0.08);
  const step = wordTokens.length > 1 ? Math.min(0.11, speechSpan / Math.max(1, wordTokens.length * 1.45)) : 0;
  return wordTokens.map((_, idx) => Number((start + lead + idx * step).toFixed(3)));
}

function isEmphasisWord(word, index, total) {
  const clean = word.replace(/[^a-z0-9%$+.]/gi, "");
  if (/\d|%|\$|\+/.test(clean)) return true;
  return total >= 3 && index >= total - 2 && clean.length >= 4;
}

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

function buildGraphicSvg(type, index, primaryAccent) {
  const id = `g${index}`;
  const common = `fill="none" stroke="url(#${id})" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"`;
  const content = {
    network: `<path class="draw-path" ${common} d="M120 210 270 130 420 230 570 120 720 210 870 115 1020 230"/><path class="draw-path" ${common} d="M270 130 330 390 570 120 610 400 870 115 910 380"/><g fill="#f2f5ff"><circle cx="120" cy="210" r="9"/><circle cx="270" cy="130" r="9"/><circle cx="420" cy="230" r="9"/><circle cx="570" cy="120" r="9"/><circle cx="720" cy="210" r="9"/><circle cx="870" cy="115" r="9"/><circle cx="1020" cy="230" r="9"/><circle cx="330" cy="390" r="7"/><circle cx="610" cy="400" r="7"/><circle cx="910" cy="380" r="7"/></g>`,
    timeline: `<path class="draw-path" ${common} d="M90 390H1040"/><path class="draw-path" ${common} d="M160 345V230H360V345M420 345V170H620V345M680 345V110H880V345"/><circle class="graphic-pulse" cx="890" cy="110" r="18" fill="${primaryAccent}"/>`,
    workflow: `<path class="draw-path" ${common} d="M180 250H430M560 250H810M310 275V390H690V275"/><rect class="graphic-node" x="90" y="170" width="190" height="150" rx="24"/><rect class="graphic-node" x="430" y="170" width="190" height="150" rx="24"/><rect class="graphic-node" x="770" y="170" width="190" height="150" rx="24"/><path class="draw-path" ${common} d="M310 390H690"/>`,
    radial: `<circle class="radial-ring" cx="560" cy="260" r="90" ${common}/><circle class="radial-ring" cx="560" cy="260" r="165" ${common}/><circle class="radial-ring" cx="560" cy="260" r="245" ${common}/><circle class="graphic-pulse" cx="560" cy="260" r="24" fill="${primaryAccent}"/>`,
    bars: `<path class="draw-path" ${common} d="M120 410H1020M180 400V300H330V400M410 400V215H560V400M640 400V130H790V400M870 400V205H1000V400"/>`,
    orbit: `<ellipse class="orbit-line" cx="560" cy="260" rx="330" ry="120" ${common}/><ellipse class="orbit-line" cx="560" cy="260" rx="330" ry="120" ${common} transform="rotate(58 560 260)"/><ellipse class="orbit-line" cx="560" cy="260" rx="330" ry="120" ${common} transform="rotate(-58 560 260)"/><circle class="graphic-pulse" cx="560" cy="260" r="25" fill="${primaryAccent}"/>`,
  }[type] || "";
  return `<svg class="graphic-svg" viewBox="0 0 1120 520" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${primaryAccent}"/><stop offset="1" stop-color="#9f9bff"/></linearGradient></defs>${content}</svg>`;
}

export async function writeMotionComposition(directory, storyboard, format, approvedAssets = [], generatedVideos = [], options = {}) {
  const profiles = {
    landscape: { width: 1920, height: 1080, fontSize: 82, smallSize: 18, padding: 104 },
    portrait: { width: 1080, height: 1920, fontSize: 76, smallSize: 20, padding: 72 },
    square: { width: 1080, height: 1080, fontSize: 70, smallSize: 17, padding: 76 },
  };
  const profile = profiles[format];
  if (!profile) throw new Error(`Unsupported video format: ${format}`);

  const total = storyboard.totalDurationSeconds;
  const theme = resolveBrandTheme(options.brandStyle);
  const whisperWords = extractWhisperWordTimings(options.captionsData);
  const assets = new Map(approvedAssets.map((asset) => [asset.assetId, asset]));
  const generatedByScene = new Map(generatedVideos.map((clip) => [clip.sceneId, clip]));

  const normalizedScenes = storyboard.scenes.map((rawScene, index) => {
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
    const wordTokens = String(scene.onScreen ?? "").trim().split(/\s+/).filter(Boolean);
    const wordCues = buildSceneWordCues(scene, wordTokens, whisperWords);
    return { scene, sceneAssets, hasSourceImage, hasGeneratedVideo, mode, layout, wordTokens, wordCues };
  });

  const scenesHtml = normalizedScenes.map(({ scene, sceneAssets, hasSourceImage, hasGeneratedVideo, mode, layout, wordTokens }, index) => {
    const wordsMarkup = wordTokens.map((word, wordIndex) => {
      const accentClass = isEmphasisWord(word, wordIndex, wordTokens.length) ? " kinetic-word-accent" : "";
      return `<span class="kinetic-word${accentClass}">${esc(word)}</span>`;
    }).join(" ");
    const images = sceneAssets.map((asset, assetIndex) => `<img class="visual-image image-layer image-layer-${assetIndex + 1}" src="${esc(asset.relativePath)}" alt="${esc(asset.alt || "Approved website image")}" data-layer="${assetIndex}"/>`).join("");
    const visual = hasGeneratedVideo
      ? ""
      : hasSourceImage
        ? `<div class="visual-media"><div class="visual-device-bar" aria-hidden="true"><i></i><i></i><i></i></div>${images}<div class="visual-sheen"></div></div>`
        : scene.visualMode === "kinetic-type"
          ? ""
          : `<div class="visual-art art-${esc(scene.graphicType)}">${buildGraphicSvg(scene.graphicType, index, theme.primaryAccent)}<div class="art-grid"></div><div class="art-orb"></div>${Array.from({ length: 10 }, (_, particle) => `<i class="particle" style="--px:${(particle * 37 + index * 19) % 97}%;--py:${(particle * 53 + index * 13) % 91}%;--delay:${(particle % 5) * 0.17}s"></i>`).join("")}</div>`;
    const copy = layout === "centered" ? "copy-centered" : layout === "split-left" ? "copy-right" : layout === "split-right" ? "copy-left" : layout === "editorial" ? "copy-editorial" : "copy-bottom";
    return `
    <section id="${esc(scene.id)}" class="clip scene scene-${esc(scene.id)} mode-${mode} layout-${esc(layout)} motion-${esc(scene.motionPreset)} transition-${esc(scene.transition)}" data-start="${scene.startSeconds}" data-duration="${scene.durationSeconds}" data-track-index="${scene.id.replace(/\D/g, "")}">
      ${visual}
      <div class="visual-vignette"></div><div class="visual-grain"></div>
      <div class="scene-shell ${copy}">
        <p class="scene-index"><span>${String(index + 1).padStart(2, "0")}</span><i></i><span>${String(storyboard.scenes.length).padStart(2, "0")}</span></p>
        <p class="scene-kicker">${esc(scene.title)}</p>
        <h1>${wordsMarkup}</h1>
        <div class="scene-footer"><span>${esc(storyboard.projectName || "VIDEO STORY")}</span><span>${mode === "source-image" ? "SOURCE VISUAL" : mode === "generated-video" ? "AI-GENERATED VIDEO" : "MOTION STUDY"}</span></div>
      </div>
      <div class="scene-progress-track" aria-hidden="true"><i class="scene-progress-fill"></i></div>
      <div class="transition-shape" aria-hidden="true"></div>
    </section>`;
  }).join("\n");

  const generatedVideoTracks = normalizedScenes.flatMap(({ scene }) => {
    const clip = generatedByScene.get(scene.id);
    if (!clip || !/^assets\/generated\/[a-zA-Z0-9._-]+\.mp4$/.test(clip.relativePath || "")) return [];
    const playbackRate = Number.isFinite(clip.playbackRate) ? Math.max(0.1, Math.min(10, clip.playbackRate)) : 1;
    return [`<div class="generated-video-frame generated-video-frame-${esc(scene.id)}"><video id="generated-video-${esc(scene.id)}" class="clip generated-video-clip" data-start="${scene.startSeconds}" data-duration="${scene.durationSeconds}" data-media-start="0" data-playback-rate="${playbackRate}" data-track-index="0" muted playsinline preload="auto" src="${esc(clip.relativePath)}"></video></div>`];
  }).join("\n");

  const generatedVideoMotion = normalizedScenes.flatMap(({ scene, hasGeneratedVideo }) => {
    if (!hasGeneratedVideo) return [];
    const selector = `.generated-video-frame-${esc(scene.id)}`;
    return [`tl.fromTo("${selector}",{scale:1.025,xPercent:-1},{scale:1.085,xPercent:1,duration:${scene.durationSeconds},ease:"none"},${scene.startSeconds});`];
  }).join("");

  const sceneTimelines = normalizedScenes.map(({ scene, mode, wordTokens, wordCues }, index) => {
    const s = {
      ...scene,
      motionPreset: mode === "generated-video" ? "none" : scene.motionPreset,
    };
    const cls = `.scene-${esc(s.id)}`;
    const start = s.startSeconds;
    const d = Math.min(0.9, Math.max(0.28, s.durationSeconds * 0.22));
    const image = `${cls} .visual-image`;
    const shell = `${cls} .scene-shell`;
    const paths = `${cls} .draw-path`;
    const particles = `${cls} .particle`;
    const progressFill = `${cls} .scene-progress-fill`;
    const wipe = `${cls} .transition-shape`;

    let motion = "";
    if (mode === "generated-video") motion = "";
    else if (mode === "source-image" && s.motionPreset === "ken-burns-out") motion = `tl.fromTo("${image}",{scale:1.28,xPercent:2,yPercent:0},{scale:1.06,xPercent:-2,yPercent:-1,duration:${s.durationSeconds},ease:"none"},${start});`;
    else if (mode === "source-image" && s.motionPreset === "pan-left") motion = `tl.fromTo("${image}",{scale:1.14,xPercent:5},{scale:1.16,xPercent:-5,duration:${s.durationSeconds},ease:"none"},${start});`;
    else if (mode === "source-image" && s.motionPreset === "pan-right") motion = `tl.fromTo("${image}",{scale:1.16,xPercent:-5},{scale:1.14,xPercent:5,duration:${s.durationSeconds},ease:"none"},${start});`;
    else if (mode === "source-image" && s.motionPreset === "parallax") motion = `tl.fromTo("${image}",{scale:1.14,xPercent:4,yPercent:2},{scale:1.24,xPercent:-4,yPercent:-2,duration:${s.durationSeconds},ease:"none"},${start});`;
    else if (mode === "source-image" && s.motionPreset === "orbit") motion = `tl.to("${image}",{scale:1.18,xPercent:3,duration:${s.durationSeconds},ease:"none"},${start});`;
    else if (mode === "source-image") motion = `tl.fromTo("${image}",{scale:1.08,xPercent:0},{scale:1.18,xPercent:${index % 2 ? 2.5 : -2.5},duration:${s.durationSeconds},ease:"none"},${start});`;
    else if (mode === "kinetic-type" || s.motionPreset === "kinetic-type") motion = `tl.to("${cls} .graphic-svg",{scale:1.08,x:24,rotation:1.5,duration:${s.durationSeconds},ease:"none"},${start});`;
    else if (s.motionPreset === "orbit") motion = `tl.to("${cls} .art-orb",{rotation:28,scale:1.08,duration:${s.durationSeconds},ease:"none"},${start});tl.to("${cls} .orbit-line",{rotation:24,transformOrigin:"center",stagger:.15,duration:${s.durationSeconds},ease:"none"},${start});`;
    else motion = `tl.to("${paths}",{strokeDashoffset:0,stagger:.08,duration:${d},ease:"power2.out"},${start + 0.14});tl.to("${cls} .graphic-svg",{scale:1.08,x:24,rotation:1.5,duration:${s.durationSeconds},ease:"none"},${start});tl.to("${cls} .art-orb",{x:-26,y:18,scale:1.08,duration:${s.durationSeconds},ease:"sine.inOut"},${start});`;

    const wordTweens = wordTokens.map((_, wordIdx) => `tl.fromTo("${cls} .kinetic-word:nth-of-type(${wordIdx + 1})",{y:28,opacity:0,filter:"blur(6px)"},{y:0,opacity:1,filter:"blur(0px)",duration:.34,ease:"power3.out"},${wordCues[wordIdx]});`).join("");
    const frameTween = mode === "source-image"
      ? `tl.fromTo("${cls} .visual-media",{y:24,opacity:.75,scale:.97},{y:0,opacity:1,scale:1,duration:${Math.min(0.75, d * 1.15)},ease:"power3.out"},${start});`
      : "";
    const shellMotion = s.transition === "push-left" ? "x:90" : (s.transition === "push-right" ? "x:-90" : "y:24");
    const transition = s.transition === "mask-reveal"
      ? `tl.fromTo("${cls}",{clipPath:"inset(0 0 0 100%)"},{clipPath:"inset(0 0 0 0%)",duration:${d},ease:"power3.inOut"},${start});`
      : s.transition === "zoom"
        ? `tl.fromTo("${cls}",{scale:1.1},{scale:1,duration:${d},ease:"power3.out"},${start});`
        : "";
    const wipeFlash = s.transition !== "cut" && index > 0
      ? `tl.fromTo("${wipe}",{scaleX:1,opacity:.22},{scaleX:0,opacity:0,duration:${Math.min(0.45, d)},ease:"power3.out"},${start});`
      : "";
    const particleTween = mode === "generated-video"
      ? ""
      : `tl.fromTo("${particles}",{y:24,opacity:.15},{y:-45,opacity:.9,stagger:.06,duration:${s.durationSeconds * 0.72},ease:"sine.inOut"},${start});`;
    const progressTween = `tl.fromTo("${progressFill}",{scaleX:0},{scaleX:1,duration:${s.durationSeconds},ease:"none"},${start});`;
    const exitFade = index < normalizedScenes.length - 1
      ? `tl.to("${cls}",{opacity:0,duration:.16,ease:"power1.in"},${Math.max(start, start + s.durationSeconds - 0.16)});`
      : "";

    return `tl.set("${cls}",{opacity:1},${start});tl.fromTo("${shell}",{opacity:0,${shellMotion}},{opacity:1,x:0,y:0,duration:${d},ease:"power3.out"},${start});${frameTween}${wordTweens}${particleTween}${progressTween}${wipeFlash}${transition}${motion}${exitFade}`;
  }).join("");

  const sceneCssThemes = theme.palettes.map((p, idx) => `.scene:nth-of-type(4n+${idx + 1}){--scene-accent:${p.accent};background:radial-gradient(ellipse at ${idx % 2 ? "24% 22%" : "74% 20%"},${p.glow}aa,transparent 52%),linear-gradient(135deg,${p.baseA},${p.baseB} 56%,#070609)}`).join("");

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=${profile.width},height=${profile.height}"><script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script><style>
    *{box-sizing:border-box}html,body{width:${profile.width}px;height:${profile.height}px;margin:0;overflow:hidden;background:#08070b;color:#fff;font-family:${theme.fontStack}}#root{position:relative;width:${profile.width}px;height:${profile.height}px;overflow:hidden;background:#08070b}.scene{--pad:${profile.padding}px;--scene-accent:${theme.primaryAccent};position:absolute;inset:0;width:${profile.width}px;height:${profile.height}px;padding:var(--pad);overflow:hidden;opacity:0;isolation:isolate}${sceneCssThemes}.visual-media,.visual-art{position:absolute;inset:-3%;overflow:hidden;z-index:-3}.mode-source-image .visual-media{inset:6% 4% 8%;border-radius:28px;border:1px solid #ffffff24;background:#0b0a10;box-shadow:0 36px 90px #000000b3,0 0 70px -20px var(--scene-accent);padding-top:34px}.mode-source-image.layout-split-left .visual-media{inset:9% 46% 9% 4%}.mode-source-image.layout-split-right .visual-media{inset:9% 4% 9% 46%}.visual-device-bar{position:absolute;top:0;left:0;right:0;height:34px;z-index:4;display:flex;align-items:center;gap:7px;padding:0 16px;background:linear-gradient(180deg,#ffffff16,#ffffff08);border-bottom:1px solid #ffffff1a}.visual-device-bar i{display:block;width:9px;height:9px;border-radius:50%;background:#ffffff38}.visual-image{position:absolute;inset:34px 0 0;width:100%;height:calc(100% - 34px);object-fit:cover;filter:saturate(.94) contrast(1.06);transform:scale(1.08);will-change:transform}.image-layer-2{opacity:.42;mix-blend-mode:screen;mask-image:linear-gradient(90deg,transparent 25%,#000 85%)}.visual-sheen{position:absolute;inset:0;background:linear-gradient(115deg,#09070a40 0%,transparent 48%,#ffffff12 52%,#09070a55 100%);pointer-events:none}.visual-vignette{position:absolute;inset:0;z-index:-2;background:linear-gradient(0deg,#060508f2 0%,#060508bf 30%,transparent 70%),linear-gradient(90deg,#09070a6e,transparent 52%,#09070a33);pointer-events:none}.visual-grain{position:absolute;inset:0;z-index:2;opacity:.08;pointer-events:none;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 180 180' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.82' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.23'/%3E%3C/svg%3E")}.visual-art{background:radial-gradient(ellipse at 50% 50%,#ffffff12,transparent 62%)}.art-grid{position:absolute;inset:0;opacity:.22;background-image:linear-gradient(#ffffff12 1px,transparent 1px),linear-gradient(90deg,#ffffff12 1px,transparent 1px);background-size:70px 70px;mask-image:radial-gradient(ellipse,#000,transparent 72%)}.graphic-svg{position:absolute;inset:10% 5%;width:90%;height:80%;overflow:visible;opacity:.86;will-change:transform}.draw-path{stroke-dasharray:1800;stroke-dashoffset:1800}.graphic-node{fill:#fff0;stroke:#ffffff55;stroke-width:2}.graphic-pulse{filter:drop-shadow(0 0 20px var(--scene-accent))}.radial-ring,.orbit-line{transform-box:fill-box;transform-origin:center;opacity:.6}.art-orb{position:absolute;width:35vw;height:35vw;max-width:740px;max-height:740px;right:8%;top:12%;border:1px solid #ffffff18;border-radius:50%;box-shadow:0 0 0 50px #ffffff08,0 0 0 110px #ffffff04;will-change:transform}.particle{position:absolute;left:var(--px);top:var(--py);width:4px;height:4px;border-radius:50%;background:var(--scene-accent);box-shadow:0 0 18px var(--scene-accent);opacity:.45}.scene-shell{position:relative;z-index:3;display:flex;flex-direction:column;justify-content:center;min-height:100%;padding-bottom:220px;max-width:${format === "landscape" ? "1280px" : "900px"};will-change:transform,opacity}.copy-right{margin-left:auto;margin-right:0;max-width:40%}.copy-left{margin-left:0;margin-right:auto;max-width:40%}.copy-centered{max-width:1050px;margin:auto;text-align:center;align-items:center;justify-content:center}.copy-editorial{max-width:70%;justify-content:center}.copy-bottom{max-width:74%;justify-content:center}.scene-index{display:flex;align-items:center;gap:13px;margin:0 0 25px;color:#ffffffb8;font:600 ${profile.smallSize}px ui-monospace,monospace;letter-spacing:.12em}.scene-index i{width:66px;height:2px;background:var(--scene-accent);box-shadow:0 0 14px var(--scene-accent)}.scene-kicker{margin:0 0 16px;color:var(--scene-accent);font:700 ${profile.smallSize}px ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase}.scene h1{max-width:1180px;margin:0;color:#fff;font-size:${profile.fontSize}px;line-height:1.04;font-weight:750;letter-spacing:-.05em;text-shadow:0 10px 50px #000b}.kinetic-word{display:inline-block;will-change:transform,opacity,filter}.kinetic-word-accent{color:#fff;text-shadow:0 0 36px var(--scene-accent),0 10px 44px #000b;text-decoration:underline;text-decoration-color:var(--scene-accent);text-decoration-thickness:4px;text-underline-offset:10px}.scene-footer{position:absolute;right:var(--pad);top:var(--pad);left:auto;display:flex;justify-content:flex-end;align-items:center;gap:14px;padding:9px 15px;border:1px solid #ffffff29;border-radius:99px;background:#09070a94;backdrop-filter:blur(10px);color:#ffffffd6;font:600 11px ui-monospace,monospace;letter-spacing:.15em}.scene-progress-track{position:absolute;left:var(--pad);right:var(--pad);bottom:28px;height:3px;background:#ffffff1a;border-radius:99px;overflow:hidden;z-index:4}.scene-progress-fill{display:block;width:100%;height:100%;background:linear-gradient(90deg,var(--scene-accent),#ffffff);transform-origin:left;transform:scaleX(0)}.transition-shape{position:absolute;z-index:5;inset:0;background:var(--scene-accent);transform:scaleX(0);transform-origin:left;pointer-events:none;mix-blend-mode:screen;opacity:0}.layout-editorial .scene-kicker{font-size:${profile.smallSize * 1.2}px}.layout-centered .scene-index{justify-content:center}.mode-source-image .scene-shell.copy-right{margin-left:58%;margin-right:0;width:38%;max-width:38%}.mode-source-image .scene-shell.copy-left{margin-left:0;margin-right:58%;width:38%;max-width:38%}.generated-video-frame{position:absolute;inset:-4%;z-index:0;overflow:hidden;pointer-events:none}.generated-video-clip{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}.scene.mode-generated-video{z-index:1;background:transparent!important}
  </style></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="${total}" data-width="${profile.width}" data-height="${profile.height}" data-fps="30">${generatedVideoTracks}${scenesHtml}<audio id="narration" class="clip" data-start="0" data-duration="${total}" data-volume="1" src="audio/narration.wav"></audio><audio id="music-bed" class="clip" data-start="0" data-duration="${total}" data-volume="0.24" src="audio/music-bed.wav"></audio></div><script>window.__timelines=window.__timelines||{};const tl=gsap.timeline({paused:true});${generatedVideoMotion}${sceneTimelines}window.__timelines.main=tl;tl.seek(0);</script></body></html>`;

  const output = join(directory, "compositions", `${format}.html`);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, html);
  return { file: relative(directory, output), ...profile, theme };
}
