import { randomInt, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { readFile, writeFile } from "node:fs/promises";

export const VIDEO_PROVIDERS = Object.freeze(["wan22", "minimax-h3"]);

export const WAN_MODEL_FILES = Object.freeze({
  diffusion: "wan2.2_ti2v_5B_fp16.safetensors",
  textEncoder: "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
  vae: "wan2.2_vae.safetensors",
});

export const MINIMAX_H3_NODE_CLASSES = Object.freeze({
  t2v: "MiniMaxH3TextToVideo",
  i2v: "MiniMaxH3ImageToVideo",
});

const OUTPUT_NODE_ID = "11";
const SAMPLE_NODE_ID = "8";
const VIDEO_FPS = 24;
const MIN_FRAMES = 17;
const MAX_FRAMES = 121;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export function getVideoProviderConfig(env = process.env, overrideProvider = "") {
  const raw = String(overrideProvider || env.VIDEO_PROVIDER || "wan22").trim().toLowerCase();
  const normalized = raw === "wan" || raw === "wan2.2" ? "wan22" : raw === "h3" || raw === "minimax_h3" ? "minimax-h3" : raw;
  if (!VIDEO_PROVIDERS.includes(normalized)) {
    throw new Error(`Unsupported video generation provider: '${raw}'. Supported providers: ${VIDEO_PROVIDERS.join(", ")}.`);
  }
  return {
    provider: normalized,
    label: normalized === "minimax-h3" ? "MiniMax H3" : "Wan 2.2 TI2V 5B",
    nativeAudioEnabled: normalized === "minimax-h3" && String(env.MINIMAX_H3_NATIVE_AUDIO || "true").trim().toLowerCase() !== "false",
    resolutionTier: String(env.MINIMAX_H3_RESOLUTION || "480p").trim().toLowerCase() === "720p" ? "720p" : "480p",
  };
}

export function getComfyConfig(env = process.env) {
  const baseUrl = String(env.COMFYUI_BASE_URL || "http://127.0.0.1:8188").trim().replace(/\/+$/, "");
  let parsed;
  try { parsed = new URL(baseUrl); } catch { throw new Error("COMFYUI_BASE_URL must be a valid HTTP(S) URL."); }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("COMFYUI_BASE_URL must be an HTTP(S) base URL without credentials, query, or fragment.");
  }
  const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname.toLowerCase());
  const token = String(env.COMFYUI_API_TOKEN || "").trim();
  if (!loopback && !token) throw new Error("Remote ComfyUI endpoints require COMFYUI_API_TOKEN; local loopback needs no token.");
  const timeoutMs = Number(env.COMFYUI_TIMEOUT_MS);
  return {
    baseUrl,
    token,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 60_000 ? Math.min(timeoutMs, 3_600_000) : 1_800_000,
  };
}

export function getWanVideoSettings(durationSeconds, format = "landscape") {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error("A generated clip needs a positive scene duration.");
  const dimensions = {
    landscape: { width: 832, height: 480 },
    portrait: { width: 480, height: 832 },
    square: { width: 640, height: 640 },
  }[format];
  if (!dimensions) throw new Error(`Unsupported generated-video format: ${format}`);
  const targetSeconds = Math.min(MAX_FRAMES / VIDEO_FPS, Math.max(MIN_FRAMES / VIDEO_FPS, durationSeconds));
  const frames = Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, Math.round((Math.round(targetSeconds * VIDEO_FPS) - 1) / 4) * 4 + 1));
  const sourceDurationSeconds = frames / VIDEO_FPS;
  return {
    ...dimensions,
    fps: VIDEO_FPS,
    frames,
    sourceDurationSeconds,
    playbackRate: Number(Math.max(0.1, Math.min(10, sourceDurationSeconds / durationSeconds)).toFixed(5)),
    steps: 20,
  };
}

export function getMiniMaxH3VideoSettings(durationSeconds, format = "landscape", env = process.env) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error("A generated clip needs a positive scene duration.");
  const resolutionTier = String(env.MINIMAX_H3_RESOLUTION || "480p").trim().toLowerCase() === "720p" ? "720p" : "480p";
  const tables = {
    "480p": { landscape: { width: 832, height: 480 }, portrait: { width: 480, height: 832 }, square: { width: 640, height: 640 } },
    "720p": { landscape: { width: 1280, height: 704 }, portrait: { width: 704, height: 1280 }, square: { width: 960, height: 960 } },
  };
  const dimensions = tables[resolutionTier][format];
  if (!dimensions) throw new Error(`Unsupported generated-video format: ${format}`);
  const targetSeconds = Math.min(MAX_FRAMES / VIDEO_FPS, Math.max(MIN_FRAMES / VIDEO_FPS, durationSeconds));
  const frames = Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, Math.round((Math.round(targetSeconds * VIDEO_FPS) - 1) / 4) * 4 + 1));
  const sourceDurationSeconds = frames / VIDEO_FPS;
  const parsedSteps = Number(env.MINIMAX_H3_STEPS || 20);
  const steps = Number.isFinite(parsedSteps) ? Math.min(40, Math.max(4, Math.round(parsedSteps))) : 20;
  return {
    ...dimensions,
    resolutionTier,
    fps: VIDEO_FPS,
    frames,
    sourceDurationSeconds,
    playbackRate: Number(Math.max(0.1, Math.min(10, sourceDurationSeconds / durationSeconds)).toFixed(5)),
    steps,
  };
}

export function getVideoSettings({ provider = "wan22", durationSeconds, format = "landscape", env = process.env }) {
  const { provider: resolved } = getVideoProviderConfig(env, provider);
  return resolved === "minimax-h3"
    ? getMiniMaxH3VideoSettings(durationSeconds, format, env)
    : getWanVideoSettings(durationSeconds, format);
}

function pickInstalledModel(list, explicitName, autoMatcher, label, envVarName) {
  const available = Array.isArray(list) ? list : [];
  if (explicitName) {
    if (!available.includes(explicitName)) {
      throw new Error(`Configured ${label} (${envVarName}=${explicitName}) is not installed in ComfyUI.`);
    }
    return explicitName;
  }
  const quantizedPriority = (name) => (/int8|fp8|nvfp4|awq|int4|gguf/i.test(name) ? 0 : 1);
  const matched = available.filter(autoMatcher).sort((a, b) => quantizedPriority(a) - quantizedPriority(b) || a.localeCompare(b));
  if (!matched.length) {
    throw new Error(`${label} for MiniMax H3 is missing from this ComfyUI instance. Install quantized weights or set ${envVarName}.`);
  }
  return matched[0];
}

export function resolveMiniMaxH3Models({ diffusionModels = [], textModels = [], vaeModels = [], env = process.env } = {}) {
  const nativeAudioRequested = String(env.MINIMAX_H3_NATIVE_AUDIO || "true").trim().toLowerCase() !== "false";
  const diffusion = pickInstalledModel(
    diffusionModels,
    String(env.MINIMAX_H3_DIFFUSION_MODEL || "").trim(),
    (name) => /minimax.*h3/i.test(name) && !/vae|lora/i.test(name),
    "MiniMax H3 diffusion model",
    "MINIMAX_H3_DIFFUSION_MODEL",
  );
  const textEncoder = pickInstalledModel(
    textModels,
    String(env.MINIMAX_H3_TEXT_ENCODER || "").trim(),
    (name) => /qwen3.*vl.*(h3|32b)|minimax.*h3.*text/i.test(name),
    "MiniMax H3 text encoder",
    "MINIMAX_H3_TEXT_ENCODER",
  );
  const videoVae = pickInstalledModel(
    vaeModels,
    String(env.MINIMAX_H3_VIDEO_VAE || "").trim(),
    (name) => /minimax.*h3.*video.*vae/i.test(name) || (/minimax.*h3.*vae/i.test(name) && !/audio/i.test(name)),
    "MiniMax H3 video VAE",
    "MINIMAX_H3_VIDEO_VAE",
  );
  let audioVae = null;
  if (nativeAudioRequested) {
    const explicitAudioVae = String(env.MINIMAX_H3_AUDIO_VAE || "").trim();
    if (explicitAudioVae) {
      audioVae = pickInstalledModel(vaeModels, explicitAudioVae, () => false, "MiniMax H3 audio VAE", "MINIMAX_H3_AUDIO_VAE");
    } else {
      audioVae = (Array.isArray(vaeModels) ? vaeModels : []).find((name) => /minimax.*h3.*audio.*vae/i.test(name)) || null;
    }
  }
  return { diffusion, textEncoder, videoVae, audioVae };
}

export function buildMiniMaxH3Workflow({
  prompt,
  negativePrompt = "text, subtitles, watermark, logo, flicker, duplicate subjects, malformed shapes, oversaturated, noisy, blurry, low quality",
  models,
  referenceImageName = "",
  seed = 1,
  durationSeconds = 3,
  format = "landscape",
  filenamePrefix = "video-factory/scene-h3",
  env = process.env,
}) {
  if (!models?.diffusion || !models?.textEncoder || !models?.videoVae) {
    throw new Error("MiniMax H3 diffusion, text encoder, and video VAE model filenames are required.");
  }
  const settings = getMiniMaxH3VideoSettings(durationSeconds, format, env);
  const positive = String(prompt || "").trim().slice(0, 1200);
  if (!positive) throw new Error("Add visual direction before generating an AI clip.");
  const resolvedSeed = Number.isSafeInteger(seed) && seed >= 0 ? seed : randomInt(1, 0x7fffffff);
  const hasAudioVae = Boolean(models.audioVae);
  const coreNodeClass = referenceImageName ? MINIMAX_H3_NODE_CLASSES.i2v : MINIMAX_H3_NODE_CLASSES.t2v;
  const coreInputs = {
    model: ["1", 0],
    clip: ["2", 0],
    vae: ["3", 0],
    prompt: positive,
    negative_prompt: String(negativePrompt || "").slice(0, 600),
    width: settings.width,
    height: settings.height,
    length: settings.frames,
    fps: settings.fps,
    seed: resolvedSeed,
  };
  if (hasAudioVae) coreInputs.audio_vae = ["4", 0];
  if (referenceImageName) coreInputs.image = ["14", 0];
  const promptGraph = {
    "1": { class_type: "UNETLoader", inputs: { unet_name: models.diffusion, weight_dtype: String(env.MINIMAX_H3_WEIGHT_DTYPE || "default").trim() || "default" } },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: models.textEncoder, type: String(env.MINIMAX_H3_CLIP_TYPE || "minimax_h3").trim() || "minimax_h3", device: String(env.MINIMAX_H3_CLIP_DEVICE || "cpu").trim() || "cpu" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: models.videoVae } },
    ...(hasAudioVae ? { "4": { class_type: "VAELoader", inputs: { vae_name: models.audioVae } } } : {}),
    "5": { class_type: coreNodeClass, inputs: coreInputs },
    "6": { class_type: "RandomNoise", inputs: { noise_seed: resolvedSeed } },
    "7": { class_type: "KSamplerSelect", inputs: { sampler_name: String(env.MINIMAX_H3_SAMPLER || "euler").trim() || "euler" } },
    "8": { class_type: "BasicScheduler", inputs: { model: ["1", 0], scheduler: String(env.MINIMAX_H3_SCHEDULER || "simple").trim() || "simple", steps: settings.steps, denoise: 1 } },
    "9": { class_type: "BasicGuider", inputs: { model: ["1", 0], conditioning: ["5", 0] } },
    "10": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["6", 0], guider: ["9", 0], sampler: ["7", 0], sigmas: ["8", 0], latent_image: ["5", 1] } },
    "11": { class_type: "VAEDecode", inputs: { samples: ["10", 0], vae: ["3", 0] } },
    ...(hasAudioVae ? { "12": { class_type: "VAEDecodeAudio", inputs: { samples: ["10", 0], audio_vae: ["4", 0] } } } : {}),
    "13": {
      class_type: "CreateVideo",
      inputs: hasAudioVae
        ? { images: ["11", 0], audio: ["12", 0], fps: settings.fps, codec: "h264" }
        : { images: ["11", 0], fps: settings.fps, codec: "h264" },
    },
    ...(referenceImageName ? { "14": { class_type: "LoadImage", inputs: { image: String(referenceImageName).replace(/^\/+|\\/g, "") } } } : {}),
    "15": {
      class_type: "SaveVideo",
      inputs: {
        video: ["13", 0],
        filename_prefix: String(filenamePrefix).replace(/[^a-zA-Z0-9_./-]/g, "_").slice(0, 120),
        format: "mp4",
        "format.codec": "h264",
      },
    },
  };
  return {
    prompt: promptGraph,
    settings,
    models,
    nativeAudioInWorkflow: hasAudioVae,
    outputNodeId: "15",
    sampleNodeId: "10",
  };
}

export function buildWanVideoWorkflow({ prompt, referenceImageName = "", seed = 1, durationSeconds = 3, format = "landscape", filenamePrefix = "video-factory/scene" }) {
  const settings = getWanVideoSettings(durationSeconds, format);
  const positive = String(prompt || "").trim().slice(0, 1200);
  if (!positive) throw new Error("Add visual direction before generating an AI clip.");
  const negative = "text, subtitles, watermark, logo, flicker, duplicate subjects, malformed shapes, oversaturated, noisy, blurry, low quality";
  const latentInputs = {
    vae: ["3", 0], width: settings.width, height: settings.height, length: settings.frames, batch_size: 1,
  };
  if (referenceImageName) latentInputs.start_image = ["12", 0];
  const promptGraph = {
    "1": { class_type: "UNETLoader", inputs: { unet_name: WAN_MODEL_FILES.diffusion, weight_dtype: "default" } },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: WAN_MODEL_FILES.textEncoder, type: "wan", device: "cpu" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: WAN_MODEL_FILES.vae } },
    "4": { class_type: "ModelSamplingSD3", inputs: { model: ["1", 0], shift: 8 } },
    "5": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: positive } },
    "6": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: negative } },
    "7": { class_type: "Wan22ImageToVideoLatent", inputs: latentInputs },
    "8": { class_type: "KSampler", inputs: {
      model: ["4", 0], positive: ["5", 0], negative: ["6", 0], latent_image: ["7", 0],
      seed: Number.isSafeInteger(seed) && seed >= 0 ? seed : randomInt(1, 0x7fffffff),
      steps: settings.steps, cfg: 5, sampler_name: "uni_pc", scheduler: "simple", denoise: 1,
    } },
    "9": { class_type: "VAEDecode", inputs: { samples: ["8", 0], vae: ["3", 0] } },
    "10": { class_type: "CreateVideo", inputs: { images: ["9", 0], fps: settings.fps, codec: "h264" } },
    [OUTPUT_NODE_ID]: { class_type: "SaveVideo", inputs: {
      video: ["10", 0], filename_prefix: String(filenamePrefix).replace(/[^a-zA-Z0-9_./-]/g, "_").slice(0, 120),
      format: "mp4", "format.codec": "h264",
    } },
  };
  if (referenceImageName) {
    promptGraph["12"] = { class_type: "LoadImage", inputs: { image: String(referenceImageName).replace(/^\/+|\\/g, "") } };
  }
  return { prompt: promptGraph, settings, outputNodeId: OUTPUT_NODE_ID, sampleNodeId: SAMPLE_NODE_ID };
}

export function getSdxlImageSettings(format = "landscape") {
  const dimensions = {
    landscape: { width: 1024, height: 576 },
    portrait: { width: 576, height: 1024 },
    square: { width: 768, height: 768 },
  }[format];
  if (!dimensions) throw new Error(`Unsupported generated-image format: ${format}`);
  return { ...dimensions, steps: 28, cfg: 6.5, sampler: "dpmpp_2m", scheduler: "karras" };
}

export function buildSdxlTextToImageWorkflow({ prompt, negativePrompt = "text, watermark, logo, duplicate subjects, malformed hands, blurry, low quality", checkpointName, seed = 1, format = "landscape", filenamePrefix = "video-factory/keyframe" }) {
  const settings = getSdxlImageSettings(format);
  const positive = String(prompt || "").trim().slice(0, 1800);
  const checkpoint = String(checkpointName || "").trim();
  if (!positive) throw new Error("Add visual direction before generating an AI keyframe.");
  if (!checkpoint || checkpoint.includes("/") || checkpoint.includes("\\")) throw new Error("Select a ComfyUI checkpoint by its exact model filename.");
  const workflow = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
    "2": { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: positive } },
    "3": { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: String(negativePrompt).slice(0, 600) } },
    "4": { class_type: "EmptyLatentImage", inputs: { width: settings.width, height: settings.height, batch_size: 1 } },
    "5": { class_type: "KSampler", inputs: {
      model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0],
      seed: Number.isSafeInteger(seed) && seed >= 0 ? seed : randomInt(1, 0x7fffffff),
      steps: settings.steps, cfg: settings.cfg, sampler_name: settings.sampler, scheduler: settings.scheduler, denoise: 1,
    } },
    "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    "7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: String(filenamePrefix).replace(/[^a-zA-Z0-9_./-]/g, "_").slice(0, 120) } },
  };
  return { prompt: workflow, settings, outputNodeId: "7", sampleNodeId: "5" };
}

function authHeaders(token, headers = {}) {
  return token ? { ...headers, Authorization: `Bearer ${token}` } : headers;
}

async function comfyFetch(config, path, init = {}) {
  const response = await fetch(`${config.baseUrl}${path}`, {
    ...init,
    headers: authHeaders(config.token, init.headers || {}),
    signal: AbortSignal.timeout(path.startsWith("/view?") ? 180_000 : 30_000),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 600);
    throw new Error(`ComfyUI ${path} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  return response;
}

export async function checkComfyService(env = process.env) {
  const config = getComfyConfig(env);
  const response = await comfyFetch(config, "/system_stats");
  const data = await response.json();
  return { available: true, version: data.system?.comfyui_version || "unknown" };
}

async function uploadReferenceImage(config, filePath, mimeType = "") {
  const bytes = await readFile(filePath);
  if (bytes.length > 5 * 1024 * 1024) throw new Error("The approved reference image exceeds the 5 MB ComfyUI upload limit.");
  const form = new FormData();
  const allowedMimeTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);
  const type = allowedMimeTypes.has(mimeType) ? mimeType : ({ ".png": "image/png", ".webp": "image/webp", ".avif": "image/avif" }[basename(filePath).match(/\.[^.]+$/)?.[0]?.toLowerCase()] || "image/jpeg");
  form.append("image", new Blob([bytes], { type }), basename(filePath));
  form.append("type", "input");
  form.append("overwrite", "true");
  const response = await comfyFetch(config, "/upload/image", { method: "POST", body: form });
  const uploaded = await response.json();
  if (typeof uploaded.name !== "string" || !uploaded.name) throw new Error("ComfyUI did not return the uploaded reference-image name.");
  return uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
}

async function verifyUploadedReferenceImage(config, imageName) {
  const [subfolder, filename] = imageName.includes("/")
    ? [imageName.slice(0, imageName.lastIndexOf("/")), imageName.slice(imageName.lastIndexOf("/") + 1)]
    : ["", imageName];
  const query = new URLSearchParams({ filename, subfolder, type: "input" });
  const response = await comfyFetch(config, `/view?${query}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw new Error("ComfyUI accepted the image upload but returned an empty or oversized input image.");
  const validSignature = bytes[0] === 0xff && bytes[1] === 0xd8
    || bytes[0] === 0x89 && String.fromCharCode(...bytes.slice(1, 4)) === "PNG"
    || String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
    || String.fromCharCode(...bytes.slice(4, 12)).includes("ftypavif");
  if (!validSignature) throw new Error("ComfyUI accepted the image upload but its input endpoint did not return valid image data.");
  return { imageName, sizeBytes: bytes.length, verified: true };
}

function websocketUrl(baseUrl, clientId) {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/$/, "")}/ws`;
  url.searchParams.set("clientId", clientId);
  return url.href;
}

async function openWebSocketMonitor(config, clientId, sampleNodeId, onProgress) {
  if (config.token || typeof WebSocket !== "function") return null;
  let socket;
  try {
    socket = new WebSocket(websocketUrl(config.baseUrl, clientId));
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error("ComfyUI WebSocket connection timed out.")), 10_000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolveOpen(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); rejectOpen(new Error("ComfyUI WebSocket connection failed.")); }, { once: true });
    });
    let promptId = "";
    let settle;
    let fail;
    let timer;
    let disconnected = false;
    const buffered = [];
    const completion = new Promise((resolveDone, rejectDone) => { settle = resolveDone; fail = rejectDone; });
    const handleMessage = (message) => {
      const data = message.data || {};
      if (data.prompt_id && data.prompt_id !== promptId) return;
      if (message.type === "progress" && data.node === sampleNodeId) onProgress?.({ value: data.value, max: data.max, node: data.node });
      if (message.type === "execution_error" && data.prompt_id === promptId) {
        clearTimeout(timer);
        fail(new Error(data.exception_message || data.error || "ComfyUI reported a generation error."));
      }
      if (message.type === "executing" && data.node === null && data.prompt_id === promptId) {
        clearTimeout(timer);
        settle();
      }
    };
    socket.addEventListener("message", (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (!promptId) buffered.push(message);
      else handleMessage(message);
    });
    socket.addEventListener("error", () => {
      disconnected = true;
      if (promptId) fail(new Error("ComfyUI WebSocket disconnected during generation."));
    }, { once: true });
    socket.addEventListener("close", () => {
      disconnected = true;
      if (promptId) fail(new Error("ComfyUI WebSocket closed during generation."));
    }, { once: true });
    return {
      wait(id) {
        promptId = id;
        if (disconnected) return Promise.reject(new Error("ComfyUI WebSocket disconnected."));
        timer = setTimeout(() => fail(new Error("ComfyUI generation timed out.")), config.timeoutMs);
        for (const message of buffered) handleMessage(message);
        buffered.length = 0;
        return completion;
      },
      close() {
        clearTimeout(timer);
        try { socket.close(); } catch { /* Socket may already be closed. */ }
      },
    };
  } catch {
    try { socket?.close(); } catch { /* Socket may already be closed. */ }
    return null;
  }
}

async function monitorByPolling(config, promptId, onProgress) {
  const deadline = Date.now() + config.timeoutMs;
  while (Date.now() < deadline) {
    const response = await comfyFetch(config, `/history/${encodeURIComponent(promptId)}`);
    const history = await response.json();
    const job = history[promptId];
    if (job?.status?.completed) {
      if (job.status.status_str !== "success") {
        const failure = (job.status.messages || []).find(([type]) => type === "execution_error")?.[1];
        throw new Error(failure?.exception_message || "ComfyUI generation failed.");
      }
      return job;
    }
    const queueResponse = await comfyFetch(config, "/queue");
    const queue = await queueResponse.json();
    const running = (queue.queue_running || []).some((entry) => entry[1] === promptId);
    const waitingIndex = (queue.queue_pending || []).findIndex((entry) => entry[1] === promptId);
    onProgress?.({ value: running ? 1 : 0, max: 1, message: running ? "ComfyUI is generating the clip." : `Waiting in the ComfyUI queue${waitingIndex >= 0 ? ` · position ${waitingIndex + 1}` : ""}.` });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2500));
  }
  throw new Error("ComfyUI generation timed out.");
}

export async function getComfyImageGenerationCapability({ env = process.env, checkpointName = env.COMFYUI_IMAGE_CHECKPOINT } = {}) {
  try {
    const config = getComfyConfig(env);
    const response = await comfyFetch(config, "/models/checkpoints");
    const checkpoints = await response.json();
    const family = String(env.COMFYUI_IMAGE_MODEL_FAMILY || "").trim().toLowerCase();
    if (family !== "sdxl") return { available: false, family: "sdxl", reason: "The text-to-image graph is specifically SDXL. Set COMFYUI_IMAGE_MODEL_FAMILY=sdxl only for a verified SDXL checkpoint; no model family is assumed.", checkpoints };
    const selected = String(checkpointName || "").trim();
    if (!selected) return { available: false, family: "sdxl", reason: "Set COMFYUI_IMAGE_CHECKPOINT to an installed SDXL-compatible checkpoint; none is selected.", checkpoints };
    if (!checkpoints.includes(selected)) return { available: false, family: "sdxl", reason: `Configured image checkpoint is not installed in ComfyUI: ${selected}`, checkpoints };
    const requiredNodes = ["CheckpointLoaderSimple", "CLIPTextEncode", "EmptyLatentImage", "KSampler", "VAEDecode", "SaveImage"];
    for (const nodeName of requiredNodes) {
      const nodeResponse = await comfyFetch(config, `/object_info/${nodeName}`);
      const definition = await nodeResponse.json();
      if (!definition[nodeName]) return { available: false, family: "sdxl", reason: `ComfyUI lacks required text-to-image node ${nodeName}.`, checkpoints };
    }
    return { available: true, family: "sdxl", checkpointName: selected, checkpoints };
  } catch (error) {
    return { available: false, family: "sdxl", reason: error.message, checkpoints: [] };
  }
}

export async function generateComfyImage({ prompt, checkpointName, format = "landscape", seed = 1, filenamePrefix, outputPath, env = process.env, onProgress, onDiagnostic }) {
  if (typeof outputPath !== "string" || !outputPath) throw new Error("A project output path is required for generated keyframes.");
  const capability = await getComfyImageGenerationCapability({ env, checkpointName });
  if (!capability.available) throw new Error(capability.reason);
  const config = getComfyConfig(env);
  const built = buildSdxlTextToImageWorkflow({ prompt, checkpointName: capability.checkpointName, format, seed, filenamePrefix });
  onDiagnostic?.({ type: "image_workflow_ready", family: capability.family, checkpointName: capability.checkpointName, settings: built.settings, positivePrompt: built.prompt["2"].inputs.text, workflow: built.prompt });
  const submittedResponse = await comfyFetch(config, "/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: built.prompt, client_id: randomUUID() }),
  });
  const submitted = await submittedResponse.json();
  if (!submitted.prompt_id) throw new Error(submitted.error?.message || "ComfyUI did not accept the image-generation prompt.");
  onDiagnostic?.({ type: "image_workflow_submitted", promptId: submitted.prompt_id, family: capability.family, checkpointName: capability.checkpointName });
  const job = await monitorByPolling(config, submitted.prompt_id, onProgress);
  if (!job?.status?.completed || job.status.status_str !== "success") throw new Error("ComfyUI image generation did not complete successfully.");
  const output = (job.outputs?.[built.outputNodeId]?.images || []).find((item) => typeof item?.filename === "string" && item.type === "output");
  if (!output || !/\.png$/i.test(output.filename) || typeof output.subfolder !== "string") throw new Error("ComfyUI completed without a safe PNG keyframe.");
  const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder, type: output.type });
  const imageResponse = await comfyFetch(config, `/view?${query}`);
  const bytes = new Uint8Array(await imageResponse.arrayBuffer());
  if (bytes.length < 16 || bytes.length > 50 * 1024 * 1024 || bytes[0] !== 0x89 || String.fromCharCode(...bytes.slice(1, 4)) !== "PNG") {
    throw new Error("ComfyUI returned an empty, oversized, or invalid PNG keyframe.");
  }
  await writeFile(outputPath, bytes, { flag: "wx" });
  const result = { promptId: submitted.prompt_id, family: capability.family, checkpointName: capability.checkpointName, settings: built.settings, output: { filename: output.filename, sizeBytes: bytes.length, width: built.settings.width, height: built.settings.height, seed: built.prompt["5"].inputs.seed } };
  onDiagnostic?.({ type: "image_output_downloaded", ...result, outputPath });
  return result;
}

async function verifyComfyNodes(config, requiredNodes) {
  const nodeDefinitions = await Promise.all(requiredNodes.map(async (nodeName) => {
    const response = await comfyFetch(config, `/object_info/${nodeName}`);
    return response.json();
  }));
  for (const [index, definition] of nodeDefinitions.entries()) {
    if (!definition[requiredNodes[index]]) throw new Error(`This ComfyUI instance does not provide the required ${requiredNodes[index]} node.`);
  }
}

async function fetchComfyInventory(config) {
  const systemResponse = await comfyFetch(config, "/system_stats");
  const system = await systemResponse.json();
  if (!system.system?.comfyui_version) throw new Error("ComfyUI did not return a valid system status.");
  const [diffusionResponse, textResponse, vaeResponse] = await Promise.all([
    comfyFetch(config, "/models/diffusion_models"),
    comfyFetch(config, "/models/text_encoders"),
    comfyFetch(config, "/models/vae"),
  ]);
  const [diffusionModels, textModels, vaeModels] = await Promise.all([diffusionResponse.json(), textResponse.json(), vaeResponse.json()]);
  return { system, diffusionModels, textModels, vaeModels };
}

async function executeComfyVideoWorkflow({ config, provider, built, verifiedReference, seedValue, outputPath, onProgress, onDiagnostic, extraDiagnostics = {} }) {
  const mode = verifiedReference ? "image-to-video" : "text-to-video";
  onDiagnostic?.({
    type: "workflow_ready",
    provider,
    mode,
    referenceImage: verifiedReference,
    settings: built.settings,
    workflow: built.prompt,
    ...extraDiagnostics,
  });
  const clientId = randomUUID();
  const wsMonitor = await openWebSocketMonitor(config, clientId, built.sampleNodeId, onProgress);
  let submitResponse;
  try {
    submitResponse = await comfyFetch(config, "/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: built.prompt, client_id: clientId }),
    });
  } catch (error) {
    wsMonitor?.close();
    throw error;
  }
  const submitted = await submitResponse.json();
  if (!submitted.prompt_id) {
    wsMonitor?.close();
    throw new Error(submitted.error?.message || "ComfyUI did not accept the generation prompt.");
  }
  onDiagnostic?.({ type: "workflow_submitted", provider, promptId: submitted.prompt_id, mode });
  let job;
  if (wsMonitor) {
    try { await wsMonitor.wait(submitted.prompt_id); }
    catch { /* REST polling is the fallback and authoritative final status. */ }
    finally { wsMonitor.close(); }
    const response = await comfyFetch(config, `/history/${encodeURIComponent(submitted.prompt_id)}`);
    const history = await response.json();
    job = history[submitted.prompt_id];
    if (!job?.status?.completed) job = await monitorByPolling(config, submitted.prompt_id, onProgress);
  } else {
    job = await monitorByPolling(config, submitted.prompt_id, onProgress);
  }
  if (!job?.status?.completed || job.status.status_str !== "success") {
    const failure = (job?.status?.messages || []).find(([type]) => type === "execution_error")?.[1];
    throw new Error(failure?.exception_message || "ComfyUI generation failed.");
  }
  const outputsNode = job.outputs?.[built.outputNodeId] || {};
  const output = [...(outputsNode.images || []), ...(outputsNode.videos || [])].find((item) => item?.metadata?.kind === "video" || /\.mp4$/i.test(item?.filename || ""));
  if (!output || typeof output.filename !== "string" || typeof output.subfolder !== "string" || output.type !== "output") {
    throw new Error("ComfyUI completed without a safe MP4 output.");
  }
  const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder, type: output.type });
  const fileResponse = await comfyFetch(config, `/view?${query}`);
  const bytes = new Uint8Array(await fileResponse.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_DOWNLOAD_BYTES) throw new Error("ComfyUI returned an empty or oversized video file.");
  await writeFile(outputPath, bytes, { flag: "wx" });
  onProgress?.({ value: 1, max: 1, message: "Generated clip downloaded into the project." });
  onDiagnostic?.({ type: "video_output_downloaded", provider, promptId: submitted.prompt_id, filename: output.filename, subfolder: output.subfolder, sizeBytes: bytes.length, outputPath });
  return {
    provider,
    promptId: submitted.prompt_id,
    mode,
    referenceImage: verifiedReference,
    workflow: built.prompt,
    output: {
      width: output.metadata?.width || built.settings.width,
      height: output.metadata?.height || built.settings.height,
      durationSeconds: output.metadata?.duration || built.settings.sourceDurationSeconds,
      fps: output.metadata?.fps || built.settings.fps,
      frameCount: output.metadata?.frame_count || built.settings.frames,
      seed: seedValue,
    },
  };
}

export async function generateWanVideoClip({ prompt, referenceImagePath, referenceImageMimeType, durationSeconds, format, seed, filenamePrefix, outputPath, env = process.env, onProgress, onDiagnostic }) {
  if (typeof outputPath !== "string" || !outputPath) throw new Error("A project output path is required for generated clips.");
  const config = getComfyConfig(env);
  const { system, diffusionModels, textModels, vaeModels } = await fetchComfyInventory(config);
  for (const [label, list, expected] of [
    ["Wan diffusion model", diffusionModels, WAN_MODEL_FILES.diffusion],
    ["Wan text encoder", textModels, WAN_MODEL_FILES.textEncoder],
    ["Wan VAE", vaeModels, WAN_MODEL_FILES.vae],
  ]) if (!list.includes(expected)) throw new Error(`${label} is missing from this ComfyUI instance: ${expected}`);
  const requiredNodes = ["UNETLoader", "CLIPLoader", "VAELoader", "ModelSamplingSD3", "CLIPTextEncode", "Wan22ImageToVideoLatent", "KSampler", "VAEDecode", "CreateVideo", "SaveVideo", ...(referenceImagePath ? ["LoadImage"] : [])];
  await verifyComfyNodes(config, requiredNodes);
  onDiagnostic?.({ type: "workflow_models_verified", provider: "wan22", version: system.system.comfyui_version, modelFiles: WAN_MODEL_FILES });
  onDiagnostic?.({ type: "reference_upload_started", localFilename: referenceImagePath ? basename(referenceImagePath) : null, mode: referenceImagePath ? "image-to-video" : "text-to-video" });
  const uploadedImage = referenceImagePath ? await uploadReferenceImage(config, referenceImagePath, referenceImageMimeType) : "";
  const verifiedReference = uploadedImage ? await verifyUploadedReferenceImage(config, uploadedImage) : null;
  if (verifiedReference) onDiagnostic?.({ type: "reference_upload_verified", ...verifiedReference });
  const built = buildWanVideoWorkflow({ prompt, referenceImageName: uploadedImage, durationSeconds, format, seed, filenamePrefix });
  return executeComfyVideoWorkflow({
    config,
    provider: "wan22",
    built,
    verifiedReference,
    seedValue: built.prompt["8"].inputs.seed,
    outputPath,
    onProgress,
    onDiagnostic,
    extraDiagnostics: {
      referenceConnected: uploadedImage ? built.prompt["7"].inputs.start_image?.[0] === "12" && built.prompt["12"].inputs.image === uploadedImage : false,
      positivePrompt: built.prompt["5"].inputs.text,
      negativePrompt: built.prompt["6"].inputs.text,
    },
  });
}

export async function generateMiniMaxH3VideoClip({ prompt, referenceImagePath, referenceImageMimeType, durationSeconds, format, seed, filenamePrefix, outputPath, env = process.env, onProgress, onDiagnostic }) {
  if (typeof outputPath !== "string" || !outputPath) throw new Error("A project output path is required for generated clips.");
  const config = getComfyConfig(env);
  const { system, diffusionModels, textModels, vaeModels } = await fetchComfyInventory(config);
  const models = resolveMiniMaxH3Models({ diffusionModels, textModels, vaeModels, env });
  const requiredNodes = [
    "UNETLoader", "CLIPLoader", "VAELoader",
    referenceImagePath ? MINIMAX_H3_NODE_CLASSES.i2v : MINIMAX_H3_NODE_CLASSES.t2v,
    "RandomNoise", "KSamplerSelect", "BasicScheduler", "BasicGuider", "SamplerCustomAdvanced",
    "VAEDecode", ...(models.audioVae ? ["VAEDecodeAudio"] : []),
    "CreateVideo", "SaveVideo", ...(referenceImagePath ? ["LoadImage"] : []),
  ];
  await verifyComfyNodes(config, requiredNodes);
  onDiagnostic?.({ type: "workflow_models_verified", provider: "minimax-h3", version: system.system.comfyui_version, modelFiles: models });
  onDiagnostic?.({ type: "reference_upload_started", localFilename: referenceImagePath ? basename(referenceImagePath) : null, mode: referenceImagePath ? "image-to-video" : "text-to-video" });
  const uploadedImage = referenceImagePath ? await uploadReferenceImage(config, referenceImagePath, referenceImageMimeType) : "";
  const verifiedReference = uploadedImage ? await verifyUploadedReferenceImage(config, uploadedImage) : null;
  if (verifiedReference) onDiagnostic?.({ type: "reference_upload_verified", ...verifiedReference });
  const built = buildMiniMaxH3Workflow({ prompt, models, referenceImageName: uploadedImage, durationSeconds, format, filenamePrefix, env });
  const result = await executeComfyVideoWorkflow({
    config,
    provider: "minimax-h3",
    built,
    verifiedReference,
    seedValue: built.prompt["6"].inputs.noise_seed,
    outputPath,
    onProgress,
    onDiagnostic,
    extraDiagnostics: {
      referenceConnected: uploadedImage ? built.prompt["5"].inputs.image?.[0] === "14" && built.prompt["14"].inputs.image === uploadedImage : false,
      nativeAudioInWorkflow: built.nativeAudioInWorkflow,
      positivePrompt: built.prompt["5"].inputs.prompt,
      negativePrompt: built.prompt["5"].inputs.negative_prompt,
    },
  });
  return { ...result, modelFiles: models, nativeAudioInWorkflow: built.nativeAudioInWorkflow };
}

export async function generateVideoClip({ provider = "", ...options }) {
  const { provider: resolved } = getVideoProviderConfig(options.env, provider);
  return resolved === "minimax-h3"
    ? generateMiniMaxH3VideoClip(options)
    : generateWanVideoClip(options);
}
