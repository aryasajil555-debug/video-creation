import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isProjectId, makeProjectId, stageDefinitions } from "../lib/projects.mjs";
import { normalizeStructuredStoryboard, parseStoryboard } from "../lib/storyboard.mjs";
import { countWords, getFailedNarrationDetails, getSuggestedWordLimit, suggestShorterNarration, validateNarrationSuggestion } from "../lib/narration-suggestion.mjs";
import { getOllamaConfig } from "../lib/ollama-config.mjs";
import { buildMiniMaxH3Workflow, buildSdxlTextToImageWorkflow, buildWanVideoWorkflow, generateComfyImage, generateVideoClip, generateWanVideoClip, getComfyConfig, getComfyImageGenerationCapability, getMiniMaxH3VideoSettings, getSdxlImageSettings, getVideoProviderConfig, getVideoSettings, getWanVideoSettings, resolveMiniMaxH3Models } from "../lib/comfyui.mjs";
import { buildSceneImagePrompt, buildSceneVideoPrompt, evaluateVisualRelevance, passesVisualQualityGate, selectSceneAssets } from "../lib/visual-relevance.mjs";
import { buildSoundDesignGraph, generateSoundDesignBed } from "../lib/audio-design.mjs";
import { extractWhisperWordTimings, resolveBrandTheme } from "../lib/motion-composition.mjs";
import { alignStoryboardToNarration, getNarrationRetrySpeed, summarizeFrameDeltas, writeComposition } from "./project-pipeline.mjs";

test("generic project IDs are path-safe and unique enough for local projects", () => {
  const id = makeProjectId("A sample project with spaces");
  assert.match(id, /^a-sample-project-with-spaces-[a-f0-9-]{8}$/);
  assert.equal(isProjectId(id), true);
  assert.equal(isProjectId("../aibqs"), false);
  assert.equal(isProjectId("UpperCase"), false);
});

test("generic workflow exposes the expected resumable stages", () => {
  assert.deepEqual(stageDefinitions.map((stage) => stage.id), [
    "brief", "capture", "source_review", "storyboard", "approval", "media", "footage", "render", "quality", "export",
  ]);
});

test("ComfyUI configuration defaults to loopback and protects remote endpoints", () => {
  assert.deepEqual(getComfyConfig({}), {
    baseUrl: "http://127.0.0.1:8188",
    token: "",
    timeoutMs: 1_800_000,
  });
  assert.throws(() => getComfyConfig({ COMFYUI_BASE_URL: "https://video-worker.example" }), /require COMFYUI_API_TOKEN/);
  assert.equal(getComfyConfig({ COMFYUI_BASE_URL: "https://video-worker.example", COMFYUI_API_TOKEN: "local-test-token" }).baseUrl, "https://video-worker.example");
  assert.throws(() => getComfyConfig({ COMFYUI_BASE_URL: "http://user:pass@127.0.0.1:8188" }), /without credentials/);
});

test("Wan 2.2 clip settings stay within frame constraints and target the requested aspect", () => {
  const short = getWanVideoSettings(0.5, "landscape");
  assert.equal(short.width, 832);
  assert.equal(short.height, 480);
  assert.equal(short.frames, 17);
  assert.equal(short.fps, 24);
  assert.ok(short.playbackRate > 1);
  const longPortrait = getWanVideoSettings(9, "portrait");
  assert.equal(longPortrait.width, 480);
  assert.equal(longPortrait.height, 832);
  assert.equal(longPortrait.frames, 121);
  assert.ok(longPortrait.playbackRate < 1);
  assert.equal(getWanVideoSettings(4, "square").width, 640);
  assert.throws(() => getWanVideoSettings(2, "panorama"), /Unsupported generated-video format/);
});

test("Wan 2.2 graph produces silent T2V or I2V MP4 outputs with bounded prompts", () => {
  const textGraph = buildWanVideoWorkflow({ prompt: "A camera glides over a forest at sunrise.", durationSeconds: 2, seed: 42 });
  assert.equal(textGraph.prompt["1"].inputs.unet_name, "wan2.2_ti2v_5B_fp16.safetensors");
  assert.equal(textGraph.prompt["7"].inputs.length, 49);
  assert.equal(textGraph.prompt["8"].inputs.steps, 20);
  assert.equal(textGraph.prompt["10"].inputs.codec, "h264");
  assert.equal(textGraph.prompt["11"].inputs.format, "mp4");
  assert.equal("audio" in textGraph.prompt["10"].inputs, false);
  assert.equal("12" in textGraph.prompt, false);
  const imageGraph = buildWanVideoWorkflow({ prompt: "Animate the approved image with a gentle camera push.", referenceImageName: "approved/image.png", durationSeconds: 2, seed: 42 });
  assert.deepEqual(imageGraph.prompt["7"].inputs.start_image, ["12", 0]);
  assert.equal(imageGraph.prompt["12"].inputs.image, "approved/image.png");
  assert.throws(() => buildWanVideoWorkflow({ prompt: "   " }), /visual direction/);
});

test("SDXL text-to-image graph is a distinct image workflow with validated aspect settings", () => {
  const graph = buildSdxlTextToImageWorkflow({ prompt: "A construction engineer reviews a site schedule at a real jobsite.", checkpointName: "sdxl-base.safetensors", seed: 42 });
  assert.equal(graph.prompt["1"].class_type, "CheckpointLoaderSimple");
  assert.equal(graph.prompt["1"].inputs.ckpt_name, "sdxl-base.safetensors");
  assert.equal(graph.prompt["4"].class_type, "EmptyLatentImage");
  assert.equal(graph.prompt["7"].class_type, "SaveImage");
  assert.equal(graph.prompt["7"].inputs.filename_prefix, "video-factory/keyframe");
  assert.equal(graph.settings.width, 1024);
  assert.equal(graph.settings.height, 576);
  assert.deepEqual(getSdxlImageSettings("portrait"), { width: 576, height: 1024, steps: 28, cfg: 6.5, sampler: "dpmpp_2m", scheduler: "karras" });
  assert.throws(() => buildSdxlTextToImageWorkflow({ prompt: "A scene", checkpointName: "../unknown.safetensors" }), /exact model filename/);
  assert.throws(() => getSdxlImageSettings("panorama"), /Unsupported generated-image format/);
});

test("SDXL capability requires an explicit family, exact installed checkpoint, and all required nodes", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/models/checkpoints") return Response.json(["sdxl-base.safetensors"]);
    if (url.pathname.startsWith("/object_info/")) return Response.json({ [url.pathname.split("/").at(-1)]: {} });
    throw new Error(`Unexpected ComfyUI request: ${url.pathname}`);
  };
  try {
    const env = { COMFYUI_BASE_URL: "http://127.0.0.1:8188" };
    assert.equal((await getComfyImageGenerationCapability({ env, checkpointName: "sdxl-base.safetensors" })).available, false);
    const checked = await getComfyImageGenerationCapability({ env: { ...env, COMFYUI_IMAGE_MODEL_FAMILY: "sdxl" }, checkpointName: "not-installed.safetensors" });
    assert.equal(checked.available, false);
    const supported = await getComfyImageGenerationCapability({ env: { ...env, COMFYUI_IMAGE_MODEL_FAMILY: "sdxl" }, checkpointName: "sdxl-base.safetensors" });
    assert.deepEqual({ available: supported.available, family: supported.family, checkpointName: supported.checkpointName }, { available: true, family: "sdxl", checkpointName: "sdxl-base.safetensors" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ComfyUI T2I validates and saves the original PNG keyframe before I2V", async () => {
  const directory = await mkdtemp(join(tmpdir(), "video-factory-comfy-t2i-"));
  const originalFetch = globalThis.fetch;
  let submittedWorkflow;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
  try {
    const outputPath = join(directory, "keyframe.png");
    globalThis.fetch = async (input, options = {}) => {
      const url = new URL(input);
      if (url.pathname === "/models/checkpoints") return Response.json(["sdxl-base.safetensors"]);
      if (url.pathname.startsWith("/object_info/")) return Response.json({ [url.pathname.split("/").at(-1)]: {} });
      if (url.pathname === "/prompt") {
        submittedWorkflow = JSON.parse(options.body).prompt;
        return Response.json({ prompt_id: "image-prompt-test" });
      }
      if (url.pathname === "/history/image-prompt-test") return Response.json({
        "image-prompt-test": { status: { completed: true, status_str: "success" }, outputs: { "7": { images: [{ filename: "keyframe.png", subfolder: "video-factory", type: "output" }] } } },
      });
      if (url.pathname === "/view") return new Response(png, { status: 200 });
      throw new Error(`Unexpected ComfyUI request: ${url.pathname}`);
    };
    const result = await generateComfyImage({
      prompt: "Original shot of an engineer studying a construction schedule.", checkpointName: "sdxl-base.safetensors", format: "landscape", seed: 42,
      outputPath, env: { COMFYUI_BASE_URL: "http://127.0.0.1:8188", COMFYUI_IMAGE_MODEL_FAMILY: "sdxl" },
    });
    assert.equal(result.promptId, "image-prompt-test");
    assert.equal(result.family, "sdxl");
    assert.equal(submittedWorkflow["1"].inputs.ckpt_name, "sdxl-base.safetensors");
    assert.equal((await readFile(outputPath)).subarray(0, 4).toString("hex"), "89504e47");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("text-only generated scenes remain AI footage and do not inherit selected website images", () => {
  const image = { assetId: "img-1111111111111111", alt: "Construction site planning dashboard", pageTitle: "Site Planning", pageUrl: "https://build.example/plans" };
  const scene = { id: "scene-01", title: "Site planning", visualMode: "generated-video", generationStrategy: "auto", assetIds: [], visual: "Subject: site engineer", evidenceIds: [] };
  const selected = selectSceneAssets([scene], [image])[0];
  assert.equal(selected.visualMode, "generated-video");
  assert.deepEqual(selected.assetIds, []);
  const requested = selectSceneAssets([{ ...scene, assetIds: [image.assetId] }], [image])[0];
  assert.equal(requested.visualMode, "generated-video");
  assert.deepEqual(requested.assetIds, [image.assetId]);
});

test("scene image and video prompts cover physical detail, camera, lighting, style, and progression", () => {
  const scene = {
    title: "Construction planning",
    visual: "Subject: a project engineer; Subject appearance: wearing a hard hat and reflective vest; Action: reviews a build schedule; Environment: an active construction site; Background: cranes and a concrete structure; Camera angle: eye-level medium shot; Camera movement: slow tracking move; Lighting: overcast natural daylight; Visual style: photorealistic documentary film; Motion progression: the engineer points to a plan as crews work behind them.",
    evidenceIds: [],
  };
  const imagePrompt = buildSceneImagePrompt(scene);
  const videoPrompt = buildSceneVideoPrompt(scene);
  for (const phrase of ["main visual subject", "subject appearance", "physical action", "environment", "background and environment", "camera angle", "camera movement", "lighting and visual style", "visual style", "motion progression"]) {
    assert.ok(imagePrompt.includes(phrase), `image prompt missing ${phrase}`);
    assert.ok(videoPrompt.includes(phrase), `video prompt missing ${phrase}`);
  }
  assert.match(imagePrompt, /single coherent moment/);
  assert.match(videoPrompt, /one continuous shot/);
});

test("temporal motion summary rejects static or missing samples", () => {
  assert.equal(summarizeFrameDeltas("lavfi.signalstats.YAVG=0.01\nlavfi.signalstats.YAVG=0.02").status, "failed");
  assert.equal(summarizeFrameDeltas("lavfi.signalstats.YAVG=2.1\nlavfi.signalstats.YAVG=3.0").present, true);
  assert.equal(summarizeFrameDeltas("no ffmpeg data").status, "unavailable");
});

test("clip approval gate requires relevant framewise review and measured motion", () => {
  const clip = { visualRelevance: { status: "evaluated", relevant: true, score: 0.9, motionCheck: { status: "passed", present: true } } };
  assert.equal(passesVisualQualityGate(clip), true);
  assert.equal(passesVisualQualityGate({ visualRelevance: { ...clip.visualRelevance, relevant: false } }), false);
  assert.equal(passesVisualQualityGate({ visualRelevance: { ...clip.visualRelevance, motionCheck: { status: "failed", present: false } } }), false);
  assert.equal(passesVisualQualityGate({ visualRelevance: { ...clip.visualRelevance, score: 0.4 } }), false);
  assert.equal(passesVisualQualityGate({ visualRelevance: { status: "unavailable" } }), false);
});

test("scene asset matching uses citations and image context instead of the first selected image", () => {
  const assets = [
    { assetId: "img-1111111111111111", alt: "Blue insulated hiking bottle", pageTitle: "Trail Bottle", pageUrl: "https://shop.example/products/bottle" },
    { assetId: "img-2222222222222222", alt: "Project planning workspace dashboard", pageTitle: "FlowDesk Teams", pageUrl: "https://flowdesk.example/teams" },
  ];
  const evidencePages = [
    { pageTitle: "Trail Bottle", pageUrl: "https://shop.example/products/bottle", facts: [{ evidenceId: "fact-11111111111111", text: "A stainless steel bottle designed for hiking." }] },
    { pageTitle: "FlowDesk Teams", pageUrl: "https://flowdesk.example/teams", facts: [{ evidenceId: "fact-22222222222222", text: "Teams manage project plans in a shared workspace." }] },
  ];
  const selected = selectSceneAssets([
    { id: "scene-01", title: "Trail Bottle", visual: "Subject: hiker; Action: drinks from insulated bottle", evidenceIds: ["fact-11111111111111"] },
    { id: "scene-02", title: "Team planning", visual: "Subject: project team; Action: reviews a planning workspace", evidenceIds: ["fact-22222222222222"] },
    { id: "scene-03", title: "A real customer support call", visual: "Subject: support agent; Action: answers a customer", evidenceIds: [] },
  ], assets, evidencePages);
  assert.deepEqual(selected.map((scene) => scene.assetIds), [["img-1111111111111111"], ["img-2222222222222222"], []]);
  assert.deepEqual(selected.map((scene) => scene.visualMode), ["source-image", "source-image", "generated-video"]);
  const titleOnlyCard = selectSceneAssets(
    [{ id: "scene-04", title: "Marine Survey Migration", visual: "Subject: survey team; Action: reviews a data migration", evidenceIds: ["fact-44444444444444"] }],
    [{ assetId: "img-4444444444444444", source: "open-graph", alt: "", pageTitle: "Marine Survey Data Migration", pageUrl: "https://shop.example/services/migration" }],
    [{ pageTitle: "Marine Survey Data Migration", pageUrl: "https://shop.example/services/migration", facts: [{ evidenceId: "fact-44444444444444", text: "Marine survey data migration service." }] }],
  )[0];
  assert.deepEqual(titleOnlyCard.assetIds, [], "a page title alone does not prove what an Open Graph image depicts");
  assert.equal(titleOnlyCard.visualMode, "generated-video");
});

test("scene prompts specify a grounded subject, action, environment, motion, camera, and lighting", () => {
  const prompt = buildSceneVideoPrompt({
    title: "Warehouse fulfillment",
    visual: "Subject: warehouse worker; Action: scans a packed order; Background: a real fulfillment workbench with labeled parcels; Movement: the worker lifts and scans one parcel; Camera: slow shoulder-height tracking move; Lighting/style: soft daylight and realistic documentary commercial photography",
    evidenceIds: ["fact-33333333333333"],
  }, {
    evidencePages: [{ pageTitle: "Order fulfillment", facts: [{ evidenceId: "fact-33333333333333", text: "The service handles order fulfillment and packing." }] }],
    referenceAsset: { alt: "Packing station", assetId: "img-3333333333333333" },
  });
  for (const phrase of ["main visual subject: warehouse worker", "action: scans a packed order", "background and environment: a real fulfillment workbench", "human or object movement: the worker lifts", "camera movement: slow shoulder-height", "lighting and visual style: soft daylight", "Use the approved image", "Exclude abstract geometry"]) {
    assert.ok(prompt.includes(phrase), `expected prompt to include ${phrase}`);
  }
});

test("scene prompt parser separates period-delimited storyboard fields without duplicating the full direction", () => {
  const prompt = buildSceneVideoPrompt({
    title: "Deck survey",
    visual: "Subject: A surveyor on deck. Action: Records one tank reading. Background: A real ship deck in daylight. Movement: The surveyor turns from gauge to phone. Camera: A steady tracking shot. Lighting/style: Natural documentary footage.",
    evidenceIds: [],
  });
  assert.match(prompt, /main visual subject: A surveyor on deck/);
  assert.match(prompt, /action: Records one tank reading/);
  assert.match(prompt, /background and environment: A real ship deck in daylight/);
  assert.doesNotMatch(prompt, /action: Subject: A surveyor on deck/);
  assert.match(prompt, /lighting and visual style: Natural documentary footage/);
});

test("visual relevance review sends representative images and parses a structured match", async () => {
  let requestBody;
  const result = await evaluateVisualRelevance({
    scene: { title: "Trail Bottle", visual: "A hiker drinks from a steel water bottle." },
    prompt: "A hiker drinks from a steel water bottle in a real trail setting.",
    frames: ["cG5nLWZyYW1l"], baseUrl: "http://127.0.0.1:11434/", model: "local-vision-model", timeoutMs: 1000,
    fetchImpl: async (url, options) => {
      assert.equal(url, "http://127.0.0.1:11434/api/chat");
      requestBody = JSON.parse(options.body);
      return Response.json({ message: { content: JSON.stringify({ relevant: true, score: 0.91, observedSubject: "hiker holding bottle", reason: "The visible person and bottle match." }) } });
    },
  });
  assert.equal(result.status, "evaluated");
  assert.equal(result.relevant, true);
  assert.equal(result.score, 0.91);
  assert.equal(result.observedSubject, "hiker holding bottle");
  assert.match(result.reason, /The visible person and bottle match/);
  assert.deepEqual(result.frameChecks, [{ relevant: true, score: 0.91, observedSubject: "hiker holding bottle" }]);
  assert.deepEqual(requestBody.messages[0].images, ["cG5nLWZyYW1l"]);
  assert.match(requestBody.messages[0].content, /Assess only this single representative frame/);
});

test("visual relevance rejects a clip when any sampled frame is blank or mismatched", async () => {
  const answers = [
    { relevant: true, score: 0.95, observedSubject: "requested screen", reason: "The screen is visible." },
    { relevant: false, score: 0.15, observedSubject: "black phone", reason: "The phone screen is blank." },
    { relevant: false, score: 0.15, observedSubject: "black frame", reason: "No relevant content is visible." },
    { relevant: false, score: 0.15, observedSubject: "black frame", reason: "No relevant content is visible." },
  ];
  const sentFrameCounts = [];
  let callIndex = 0;
  const result = await evaluateVisualRelevance({
    scene: { title: "Calculation screen", visual: "Show the approved calculation screen throughout the clip." },
    prompt: "Preserve the provided calculation-screen reference.",
    frames: ["frame-1", "frame-2", "frame-3", "frame-4"],
    baseUrl: "http://127.0.0.1:11434", model: "local-vision-model", timeoutMs: 1000,
    fetchImpl: async (_url, options) => {
      sentFrameCounts.push(JSON.parse(options.body).messages[0].images.length);
      return Response.json({ message: { content: JSON.stringify(answers[callIndex++]) } });
    },
  });
  assert.deepEqual(sentFrameCounts, [1, 1, 1, 1], "each temporal sample is judged independently");
  assert.equal(result.status, "evaluated");
  assert.equal(result.relevant, false);
  assert.equal(result.frameChecks.filter((frame) => frame.relevant).length, 1);
  assert.match(result.reason, /1\/4 sampled frames matched/);
  assert.match(result.reason, /Frame 2: mismatch/);
});

test("visual relevance does not accept a mostly matching I2V clip with one corrupted screen frame", async () => {
  const answers = [
    { relevant: true, score: 0.95, observedSubject: "approved calculation screen", reason: "The approved screen matches." },
    { relevant: true, score: 0.95, observedSubject: "approved calculation screen", reason: "The approved screen matches." },
    { relevant: false, score: 0.45, observedSubject: "unrelated placeholder UI", reason: "The screen text and layout no longer match the reference." },
    { relevant: true, score: 0.95, observedSubject: "approved calculation screen", reason: "The approved screen matches." },
  ];
  let callIndex = 0;
  const result = await evaluateVisualRelevance({
    scene: { title: "Calculation Review", visual: "Preserve the exact approved calculation-breakdown screen throughout." },
    prompt: "Preserve the reference UI exactly.", frames: ["1", "2", "3", "4"],
    baseUrl: "http://127.0.0.1:11434", model: "local-vision-model", timeoutMs: 1000,
    fetchImpl: async () => Response.json({ message: { content: JSON.stringify(answers[callIndex++]) } }),
  });
  assert.equal(result.relevant, false, "one visibly corrupted screen frame must fail the clip-wide check");
  assert.match(result.reason, /3\/4 sampled frames matched/);
  assert.equal(result.frameChecks[2].relevant, false);
});

test("ComfyUI reference image upload is verified and connected to the I2V latent node", async () => {
  const directory = await mkdtemp(join(tmpdir(), "video-factory-comfy-upload-"));
  const originalFetch = globalThis.fetch;
  const events = [];
  let submittedWorkflow;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  try {
    const referencePath = join(directory, "reference.png");
    const outputPath = join(directory, "out.mp4");
    await writeFile(referencePath, png);
    globalThis.fetch = async (input, options = {}) => {
      const url = new URL(input);
      if (url.pathname === "/system_stats") return Response.json({ system: { comfyui_version: "test" } });
      if (url.pathname.startsWith("/models/")) return Response.json(["wan2.2_ti2v_5B_fp16.safetensors", "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "wan2.2_vae.safetensors"]);
      if (url.pathname.startsWith("/object_info/")) return Response.json({ [url.pathname.split("/").at(-1)]: {} });
      if (url.pathname === "/upload/image") return Response.json({ name: "reference.png", subfolder: "" });
      if (url.pathname === "/view" && url.searchParams.get("type") === "input") return new Response(png, { status: 200 });
      if (url.pathname === "/prompt") {
        submittedWorkflow = JSON.parse(options.body).prompt;
        return Response.json({ prompt_id: "prompt-test" });
      }
      if (url.pathname === "/history/prompt-test") return Response.json({
        "prompt-test": {
          status: { completed: true, status_str: "success" },
          outputs: { "11": { images: [{ filename: "out.mp4", subfolder: "video-factory", type: "output", metadata: { kind: "video" } }] } },
        },
      });
      if (url.pathname === "/view") return new Response(Buffer.alloc(2048, 1), { status: 200 });
      throw new Error(`Unexpected ComfyUI request: ${url.pathname}`);
    };
    const result = await generateWanVideoClip({
      prompt: "A hiker drinks from the approved steel bottle on a forest trail.", referenceImagePath: referencePath, referenceImageMimeType: "image/png",
      durationSeconds: 2, format: "landscape", seed: 42, filenamePrefix: "test/scene", outputPath,
      env: { COMFYUI_BASE_URL: "https://comfy.example", COMFYUI_API_TOKEN: "test-only-token" },
      onDiagnostic: (event) => events.push(event),
    });
    assert.equal(result.mode, "image-to-video");
    assert.equal(submittedWorkflow["12"].inputs.image, "reference.png");
    assert.deepEqual(submittedWorkflow["7"].inputs.start_image, ["12", 0]);
    assert.equal(events.find((event) => event.type === "reference_upload_verified").verified, true);
    assert.equal(events.find((event) => event.type === "workflow_ready").referenceConnected, true);
    assert.ok(events.some((event) => event.type === "workflow_submitted" && event.promptId === "prompt-test"));
    assert.ok(events.some((event) => event.type === "video_output_downloaded"));
  } finally {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("Ollama defaults preserve the quality model and allow cold local inference", () => {
  const config = getOllamaConfig({});
  assert.equal(config.model, "qwen3.5:9b");
  assert.equal(config.timeoutMs, 600_000);
  assert.equal(config.numCtx, 32_768);
  assert.equal(config.keepAlive, "30m");
  assert.deepEqual(getOllamaConfig({ OLLAMA_MODEL: "custom-quality-model", OLLAMA_TIMEOUT_MS: "900000", OLLAMA_NUM_CTX: "24576", OLLAMA_KEEP_ALIVE: "15m" }), {
    baseUrl: "http://127.0.0.1:11434",
    model: "custom-quality-model",
    timeoutMs: 900_000,
    numCtx: 24_576,
    keepAlive: "15m",
  });
  assert.equal(getOllamaConfig({ OLLAMA_TIMEOUT_MS: "10", OLLAMA_NUM_CTX: "1024" }).timeoutMs, 600_000);
  assert.equal(getOllamaConfig({ OLLAMA_TIMEOUT_MS: "10", OLLAMA_NUM_CTX: "1024" }).numCtx, 32_768);
});

test("parses Ollama markdown into stable structured scenes and timecodes", () => {
  const markdown = `### Scene 1: Introduction\n* **Duration:** 12 sec\n* **Visual Direction:** A simple title card.\n* **On-Screen Copy:** Welcome\n* **Narration:** Introduce the idea.\n\n### Scene 2: Details\n* **Duration:** 18 sec\n* **Visual Direction:** Show a generic product flow.\n* **On-Screen Copy:** See how it works\n* **Narration:** Explain the key steps.`;
  const scenes = parseStoryboard(markdown);
  assert.equal(scenes.length, 2);
  assert.equal(scenes[0].id, "scene-01");
  assert.equal(scenes[0].startSeconds, 0);
  assert.equal(scenes[1].startSeconds, 12);
  assert.equal(scenes[1].onScreen, "See how it works");
});

test("rejects incomplete or unstructured model output", () => {
  assert.throws(() => parseStoryboard("I could not produce a storyboard."), /No scene headings found/);
});

test("keeps factuality checklist text out of spoken narration", () => {
  const markdown = `### Scene 1: Wrap\n* **Duration:** 5 sec\n* **Visual Direction:** End card.\n* **On-Screen Copy:** Request a demo.\n* **Narration:** Request a demo today. **Factuality Checklist:** Product claims verified.`;
  assert.equal(parseStoryboard(markdown)[0].narration, "Request a demo today.");
});

test("parses Ollama markdown even when it omits the expected bullet and bold markers", () => {
  const markdown = `### Scene 1: Start\nDuration: 8 sec\nVisual Direction: Use a neutral abstract background.\nOn-Screen Copy: A clear message.\nNarration: Introduce the idea.\n\n### Scene 2: Finish\nDuration: 7 seconds\nVisual Direction: End on a simple call to action.\nOn-Screen Copy: Take the next step.\nNarration: Invite the viewer to continue.\n\n### Factuality Checklist\n- Claims checked.`;
  const storyboard = parseStoryboard(markdown, { targetDurationSeconds: 15 });
  assert.equal(storyboard.length, 2);
  assert.equal(storyboard[1].startSeconds, 8);
  assert.equal(storyboard[1].narration, "Invite the viewer to continue.");
});

test("parses the exact no-bullet bold-label format from the failed model draft", () => {
  const markdown = `### Scene 1: Introduction\n**Duration:** 8 sec\n**Visual Direction:** A neutral opening card.\n**On-Screen Copy:** Introduce the product.\n**Narration:** Welcome to the product.\n\n### Scene 2: Close\n**Duration:** 7 sec\n**Visual Direction:** End on a simple CTA.\n**On-Screen Copy:** Start today.\n**Narration:** Get started today.\n\n### Factuality Checklist\n- Claims match the source.`;
  const scenes = parseStoryboard(markdown, { targetDurationSeconds: 15 });
  assert.equal(scenes.length, 2);
  assert.equal(scenes[0].durationSeconds, 8);
  assert.equal(scenes[1].narration, "Get started today.");
});

test("accepts structured scene data and reports exact missing fields", () => {
  const valid = normalizeStructuredStoryboard({ creativeStrategy: { companySummary: "A verified product.", targetAudience: "Project teams", selectedTopics: ["planning"], evidenceIds: ["fact-11111111111111"] }, scenes: [
    { title: "Start", durationSeconds: 6, onScreen: "Start here.", visual: "Simple shapes.", narration: "Start here." },
    { title: "Finish", durationSeconds: 9, onScreen: "Continue.", visual: "A closing card.", narration: "Continue." },
  ] }, { targetDurationSeconds: 15 });
  assert.equal(valid.totalDurationSeconds, 15);
  assert.equal(valid.scenes[0].visualMode, "inspired-graphic");
  assert.equal(valid.scenes[0].generationStrategy, "auto");
  assert.equal(valid.creativeStrategy.companySummary, "A verified product.");
  assert.equal(valid.scenes[0].graphicType, "orbit");
  assert.match(valid.scenes[0].motionPreset, /ken-burns-in|pan-left|draw-on|kinetic-type/);
  assert.throws(() => normalizeStructuredStoryboard({ scenes: [{ title: "Broken", durationSeconds: 15, onScreen: "Copy", visual: "Only." }] }), /narration/);
  assert.throws(() => normalizeStructuredStoryboard({ scenes: valid.scenes }, { targetDurationSeconds: 30 }), /30s/);
  const generated = normalizeStructuredStoryboard({ scenes: [{ title: "Shot", durationSeconds: 15, onScreen: "Show the idea", visual: "A slow camera move through a real forest.", narration: "The story begins.", visualMode: "generated-video" }] });
  assert.equal(generated.scenes[0].visualMode, "generated-video");
});

test("calculates one bounded speed retry for narration near the scene limit", () => {
  assert.equal(getNarrationRetrySpeed(1, 5.9, 6), 1.029);
  assert.equal(getNarrationRetrySpeed(1, 4, 6), null);
  assert.equal(getNarrationRetrySpeed(1, 9.387, 6), 1.15);
  assert.equal(getNarrationRetrySpeed(1, Number.NaN, 6), null);
  assert.equal(getNarrationRetrySpeed(0, 7, 6), null);
});

test("aligns scene timings to measured narration on one contiguous frame-based timeline", () => {
  const storyboard = {
    totalDurationSeconds: 10,
    scenes: [
      { id: "scene-01", startSeconds: 0, durationSeconds: 6, narration: "First line." },
      { id: "scene-02", startSeconds: 6, durationSeconds: 4, narration: "Second line." },
    ],
  };
  const timeline = alignStoryboardToNarration(storyboard, [9, 2]);
  const [first, second] = timeline.scenes;
  assert.equal(first.startSeconds, 0);
  assert.equal(first.startSeconds + first.durationSeconds, second.startSeconds);
  assert.equal(second.startSeconds + second.durationSeconds, timeline.totalDurationSeconds);
  assert.equal(first.durationSeconds * 30, Math.round(first.durationSeconds * 30));
  assert.equal(second.durationSeconds * 30, Math.round(second.durationSeconds * 30));
  assert.ok(first.durationSeconds > storyboard.scenes[0].durationSeconds);
  assert.ok(second.durationSeconds < storyboard.scenes[1].durationSeconds);
  assert.ok(first.narrationTempo >= 0.85 && first.narrationTempo <= 1.18);
  assert.ok(second.narrationTempo >= 0.85 && second.narrationTempo <= 1.18);
  assert.equal(timeline.narrationTimeline.adjusted, true);
  assert.equal(storyboard.scenes[0].durationSeconds, 6, "alignment must not mutate the approved storyboard");
});

test("keeps storyboard durations when narration already fits natural pacing limits", () => {
  const storyboard = { totalDurationSeconds: 10, scenes: [
    { id: "scene-01", startSeconds: 0, durationSeconds: 6 },
    { id: "scene-02", startSeconds: 6, durationSeconds: 4 },
  ] };
  const timeline = alignStoryboardToNarration(storyboard, [6.2, 3.8]);
  assert.deepEqual(timeline.scenes.map(({ startSeconds, durationSeconds }) => ({ startSeconds, durationSeconds })), [
    { startSeconds: 0, durationSeconds: 6 },
    { startSeconds: 6, durationSeconds: 4 },
  ]);
  assert.equal(timeline.totalDurationSeconds, 10);
  assert.equal(timeline.narrationTimeline.adjusted, false);
});

test("prepares a bounded narration suggestion only for the failed scene awaiting review", () => {
  const storyboard = {
    scenes: [
      { id: "scene-01", durationSeconds: 6, narration: "Hello there." },
      { id: "scene-02", durationSeconds: 6, narration: "A longer original narration with several unnecessary words for this short video scene." },
    ],
  };
  const project = {
    approvedRevision: null,
    stages: {
      storyboard: { status: "needs_review" },
      media: { status: "failed", message: "Scene 2: Narration is 9.4 seconds for a 6-second scene." },
    },
  };
  const issue = getFailedNarrationDetails(project, storyboard);
  assert.equal(issue.scene.id, "scene-02");
  assert.equal(issue.speechDurationSeconds, 9.4);
  const wordLimit = getSuggestedWordLimit(issue.scene.narration, issue.scene.durationSeconds, issue.speechDurationSeconds);
  assert.ok(wordLimit < countWords(issue.scene.narration));
  assert.equal(validateNarrationSuggestion("A concise scene narration.", issue.scene.narration, wordLimit), "A concise scene narration.");
  assert.throws(() => validateNarrationSuggestion(issue.scene.narration, issue.scene.narration, wordLimit), /could not make.*short enough/i);
  assert.equal(getFailedNarrationDetails({ ...project, approvedRevision: 3 }, storyboard), null);
  assert.equal(getFailedNarrationDetails({ ...project, stages: { ...project.stages, storyboard: { status: "complete" } } }, storyboard), null);
});

test("requests an explicit local-model narration proposal and refuses claim-dropping responses", async () => {
  const original = "A company reduces planning time by eighty percent and optimizes crew schedules.";
  let requestUrl = "";
  let requestBody = null;
  const suggestion = await suggestShorterNarration({
    narration: original,
    sceneDurationSeconds: 6,
    maxWords: 10,
    baseUrl: "http://127.0.0.1:11434/",
    model: "local-test-model",
    timeoutMs: 1000,
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestBody = JSON.parse(options.body);
      return Response.json({ message: { content: JSON.stringify({ canShorten: true, narration: "Company cuts planning time by 80% and optimizes crews." }) } });
    },
  });
  assert.equal(requestUrl, "http://127.0.0.1:11434/api/chat");
  assert.equal(requestBody.model, "local-test-model");
  assert.match(requestBody.messages[0].content, /every factual claim/);
  assert.equal(suggestion, "Company cuts planning time by 80% and optimizes crews.");
  await assert.rejects(() => suggestShorterNarration({
    narration: original,
    sceneDurationSeconds: 6,
    maxWords: 10,
    baseUrl: "http://127.0.0.1:11434",
    model: "local-test-model",
    timeoutMs: 1000,
    fetchImpl: async () => Response.json({ message: { content: JSON.stringify({ canShorten: false, narration: "" }) } }),
  }), /could not preserve every claim/i);
});

test("generic composition generation uses requested profile and project-owned media only", async () => {
  const directory = await mkdtemp(join(tmpdir(), "video-factory-composition-"));
  try {
    const alignedStoryboard = alignStoryboardToNarration({
      totalDurationSeconds: 15,
      projectName: "Neutral demo",
      scenes: [{ id: "scene-01", title: "A title", startSeconds: 0, durationSeconds: 15, onScreen: "Start <here>", visual: "Use the approved product image with a slow push-in.", visualMode: "source-image", assetIds: ["img-0123456789abcdef"], narration: "A line of narration." }],
    }, [18.5]);
    const composition = await writeComposition(directory, {
      ...alignedStoryboard,
    }, "portrait", [{ assetId: "img-0123456789abcdef", relativePath: "../capture/assets/images/img-0123456789abcdef.png", alt: "Approved product screenshot" }]);
    const html = await readFile(join(directory, composition.file), "utf8");
    assert.equal(composition.width, 1080);
    assert.equal(composition.height, 1920);
    assert.equal(alignedStoryboard.totalDurationSeconds, 15.7);
    assert.match(html, /data-duration="15\.7"/);
    assert.match(html, /Start<\/span> <span class="kinetic-word">&lt;here&gt;/);
    assert.match(html, /Approved product screenshot/);
    assert.match(html, /capture\/assets\/images\/img-0123456789abcdef\.png/);
    assert.match(html, /mask-reveal|push-left|push-right|transition-zoom/);
    assert.match(html, /graphic-svg/);
    assert.match(html, /draw-path|kinetic-word/);
    assert.match(html, /id="narration"[^>]+src="audio\/narration\.wav"/);
    assert.match(html, /id="music-bed"[^>]+src="audio\/music-bed\.wav"/);
    assert.doesNotMatch(html, /A clean title card with a simple geometric pattern/);
    assert.doesNotMatch(html, /aibqs|Space BQS/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("generated video is a silent, timed root-level clip behind the approved scene copy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "video-factory-comfy-composition-"));
  try {
    const composition = await writeComposition(directory, {
      totalDurationSeconds: 3,
      projectName: "AI footage test",
      scenes: [{ id: "scene-01", title: "A title", startSeconds: 0, durationSeconds: 3, onScreen: "Start here", visual: "A cinematic macro shot.", visualMode: "generated-video", assetIds: [], narration: "A line." }],
    }, "landscape", [], [{ sceneId: "scene-01", relativePath: "assets/generated/scene-01-r1-deadbeef.mp4", playbackRate: 0.75 }]);
    const html = await readFile(join(directory, composition.file), "utf8");
    const videoIndex = html.indexOf('<video id="generated-video-scene-01"');
    const sceneIndex = html.indexOf('<section id="scene-01" class="clip scene scene-scene-01 mode-generated-video');
    assert.ok(videoIndex >= 0 && videoIndex < sceneIndex, "generated clip should be a root sibling before the timed graphics scene");
    assert.match(html, /class="clip generated-video-clip"[^>]*data-start="0" data-duration="3" data-media-start="0" data-playback-rate="0\.75"[^>]*muted playsinline/);
    assert.match(html, /src="assets\/generated\/scene-01-r1-deadbeef\.mp4"/);
    assert.match(html, /tl\.fromTo\("\.generated-video-frame-scene-01"/);
    assert.match(html, /scene-shell copy-bottom/);
    assert.match(html, /\.scene\.mode-generated-video\{z-index:1;background:transparent!important\}/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("composition refuses missing generated footage and generic inspired-graphic fallbacks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "video-factory-visual-fallback-"));
  const storyboardFor = (visualMode) => ({
    totalDurationSeconds: 3,
    scenes: [{ id: "scene-01", title: "A specific service", startSeconds: 0, durationSeconds: 3, onScreen: "See the service", visual: "Subject: a field surveyor; Action: reviews a survey", visualMode, assetIds: [], narration: "A line." }],
  });
  try {
    await assert.rejects(() => writeComposition(directory, storyboardFor("generated-video"), "landscape"), /requires a reviewed and approved generated clip/);
    await assert.rejects(() => writeComposition(directory, storyboardFor("inspired-graphic"), "landscape"), /generic inspired-graphic fallback/);
    const composition = await writeComposition(directory, storyboardFor("kinetic-type"), "landscape");
    const html = await readFile(join(directory, composition.file), "utf8");
    assert.match(html, /mode-kinetic-type/);
    assert.doesNotMatch(html, /<div class="visual-art art-/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("video provider selection defaults to wan22, supports minimax-h3, and rejects unknown providers", () => {
  assert.equal(getVideoProviderConfig({}).provider, "wan22");
  assert.equal(getVideoProviderConfig({ VIDEO_PROVIDER: "minimax-h3" }).provider, "minimax-h3");
  assert.equal(getVideoProviderConfig({ VIDEO_PROVIDER: "h3" }).label, "MiniMax H3");
  assert.equal(getVideoProviderConfig({}, "minimax_h3").provider, "minimax-h3");
  assert.throws(() => getVideoProviderConfig({ VIDEO_PROVIDER: "unknown-engine" }), /Unsupported video generation provider/);
  assert.equal(getVideoSettings({ provider: "minimax-h3", durationSeconds: 3, format: "landscape", env: {} }).width, 832);
  assert.equal(getMiniMaxH3VideoSettings(3, "landscape", { MINIMAX_H3_RESOLUTION: "720p" }).width, 1280);
  assert.equal(getMiniMaxH3VideoSettings(3, "portrait", { MINIMAX_H3_RESOLUTION: "720p" }).height, 1280);
});

test("MiniMax H3 model resolution prefers quantized weights, honors overrides, and checks missing components", () => {
  const inventory = {
    diffusionModels: ["minimax_h3_bf16.safetensors", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"],
    textModels: ["qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"],
    vaeModels: ["minimax_h3_video_vae_fp16.safetensors", "minimax_h3_audio_vae_fp32.safetensors"],
  };
  const resolved = resolveMiniMaxH3Models(inventory);
  assert.equal(resolved.diffusion, "minimax_h3_fl2va_pruned_int8_convrot.safetensors");
  assert.equal(resolved.textEncoder, "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors");
  assert.equal(resolved.videoVae, "minimax_h3_video_vae_fp16.safetensors");
  assert.equal(resolved.audioVae, "minimax_h3_audio_vae_fp32.safetensors");
  assert.equal(resolveMiniMaxH3Models({ ...inventory, env: { MINIMAX_H3_NATIVE_AUDIO: "false" } }).audioVae, null);
  assert.throws(() => resolveMiniMaxH3Models({ diffusionModels: [], textModels: inventory.textModels, vaeModels: inventory.vaeModels }), /MINIMAX_H3_DIFFUSION_MODEL/);
  assert.throws(() => resolveMiniMaxH3Models({ ...inventory, env: { MINIMAX_H3_DIFFUSION_MODEL: "missing-file.safetensors" } }), /not installed/);
});

test("MiniMax H3 graph builds T2V and I2V workflows with dual VAEs or silent video mode", () => {
  const models = {
    diffusion: "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
    textEncoder: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
    videoVae: "minimax_h3_video_vae_fp16.safetensors",
    audioVae: "minimax_h3_audio_vae_fp32.safetensors",
  };
  const t2v = buildMiniMaxH3Workflow({ prompt: "A studio product turntable reveals brushed aluminum hardware.", models, durationSeconds: 2, seed: 11 });
  assert.equal(t2v.prompt["5"].class_type, "MiniMaxH3TextToVideo");
  assert.equal("4" in t2v.prompt, true);
  assert.equal("12" in t2v.prompt, true);
  assert.deepEqual(t2v.prompt["13"].inputs.audio, ["12", 0]);
  assert.equal("14" in t2v.prompt, false);
  const i2v = buildMiniMaxH3Workflow({ prompt: "Animate the approved bottle shot with soft sunlight.", models: { ...models, audioVae: null }, referenceImageName: "bottle.png", durationSeconds: 2, seed: 11 });
  assert.equal(i2v.prompt["5"].class_type, "MiniMaxH3ImageToVideo");
  assert.deepEqual(i2v.prompt["5"].inputs.image, ["14", 0]);
  assert.equal(i2v.prompt["14"].inputs.image, "bottle.png");
  assert.equal("audio" in i2v.prompt["13"].inputs, false);
});

test("generateVideoClip dispatches MiniMax H3 T2V and I2V against mocked ComfyUI without breaking Wan 2.2", async () => {
  const directory = await mkdtemp(join(tmpdir(), "video-factory-h3-dispatch-"));
  const originalFetch = globalThis.fetch;
  let lastSubmitted;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  try {
    const refPath = join(directory, "ref.png");
    await writeFile(refPath, png);
    globalThis.fetch = async (input, options = {}) => {
      const url = new URL(input);
      if (url.pathname === "/system_stats") return Response.json({ system: { comfyui_version: "0.48.0" } });
      if (url.pathname === "/models/diffusion_models") return Response.json(["wan2.2_ti2v_5B_fp16.safetensors", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"]);
      if (url.pathname === "/models/text_encoders") return Response.json(["umt5_xxl_fp8_e4m3fn_scaled.safetensors", "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"]);
      if (url.pathname === "/models/vae") return Response.json(["wan2.2_vae.safetensors", "minimax_h3_video_vae_fp16.safetensors", "minimax_h3_audio_vae_fp32.safetensors"]);
      if (url.pathname.startsWith("/object_info/")) return Response.json({ [url.pathname.split("/").at(-1)]: {} });
      if (url.pathname === "/upload/image") return Response.json({ name: "ref.png", subfolder: "" });
      if (url.pathname === "/view" && url.searchParams.get("type") === "input") return new Response(png, { status: 200 });
      if (url.pathname === "/prompt") {
        lastSubmitted = JSON.parse(options.body).prompt;
        return Response.json({ prompt_id: "h3-prompt-test" });
      }
      if (url.pathname === "/history/h3-prompt-test") return Response.json({
        "h3-prompt-test": { status: { completed: true, status_str: "success" }, outputs: { "15": { images: [{ filename: "h3.mp4", subfolder: "video-factory", type: "output", metadata: { kind: "video" } }] } } },
      });
      if (url.pathname === "/view") return new Response(Buffer.alloc(2048, 1), { status: 200 });
      throw new Error(`Unexpected ComfyUI request: ${url.pathname}`);
    };
    const env = { VIDEO_PROVIDER: "minimax-h3", COMFYUI_BASE_URL: "http://127.0.0.1:8188" };
    const t2vResult = await generateVideoClip({ prompt: "A sunrise pans over a modern studio.", durationSeconds: 2, format: "landscape", seed: 7, outputPath: join(directory, "t2v.mp4"), env });
    assert.equal(t2vResult.provider, "minimax-h3");
    assert.equal(t2vResult.mode, "text-to-video");
    assert.equal(lastSubmitted["5"].class_type, "MiniMaxH3TextToVideo");
    const i2vResult = await generateVideoClip({ prompt: "Animate the studio bottle with subtle reflections.", referenceImagePath: refPath, durationSeconds: 2, format: "landscape", seed: 9, outputPath: join(directory, "i2v.mp4"), env });
    assert.equal(i2vResult.provider, "minimax-h3");
    assert.equal(i2vResult.mode, "image-to-video");
    assert.equal(lastSubmitted["5"].class_type, "MiniMaxH3ImageToVideo");
    assert.deepEqual(lastSubmitted["5"].inputs.image, ["14", 0]);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("customer-facing frontend pages and clip messages avoid internal model and engine names", async () => {
  const projectRoot = join(import.meta.dirname, "..");
  const files = [
    join(projectRoot, "app", "layout.jsx"),
    join(projectRoot, "app", "page.jsx"),
    join(projectRoot, "app", "projects", "[id]", "page.jsx"),
    join(projectRoot, "app", "api", "projects", "[id]", "clips", "route.js"),
    join(projectRoot, "lib", "projects.mjs"),
    join(projectRoot, "lib", "start-job.mjs"),
  ];
  for (const file of files) {
    const raw = await readFile(file, "utf8");
    const visible = raw.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/<\/?h[1-6]\b[^>]*>/gi, "");
    assert.doesNotMatch(visible, /\b(Wan\s*(?:2\.2|T2V|I2V)|MiniMax(?:\s*[-_]?H3)?|SDXL|ComfyUI|HyperFrames|Qwen)\b/i, `${file} should keep model/engine names out of customer-facing copy`);
  }
});

test("motion composition applies sanitized brand colors, device frame, and Whisper word cues", async () => {
  const safeTheme = resolveBrandTheme({ accentColor: "rgb(225, 45, 80)", fontFamily: "Space Grotesk; color:red" });
  assert.equal(safeTheme.primaryAccent, "#e12d50");
  assert.equal(safeTheme.hasBrandAccent, true);
  assert.doesNotMatch(safeTheme.fontStack, /;/);

  const words = extractWhisperWordTimings({
    transcription: [
      { tokens: [{ text: " Build", offsets: { from: 420, to: 700 } }, { text: " faster", offsets: { from: 910, to: 1200 } }] },
    ],
  });
  assert.deepEqual(words.map((w) => [w.text, w.startSeconds]), [["Build", 0.42], ["faster", 0.91]]);

  const directory = await mkdtemp(join(tmpdir(), "video-factory-brand-motion-"));
  try {
    const composition = await writeComposition(directory, {
      totalDurationSeconds: 4,
      projectName: "Brand Motion",
      scenes: [
        { id: "scene-01", title: "Hero", startSeconds: 0, durationSeconds: 2, onScreen: "Build faster", visualMode: "source-image", assetIds: ["img-0123456789abcdef"], transition: "mask-reveal", narration: "Build faster today." },
        { id: "scene-02", title: "Scale", startSeconds: 2, durationSeconds: 2, onScreen: "Save 40% time", visualMode: "kinetic-type", assetIds: [], transition: "push-left", narration: "Save forty percent time." },
      ],
    }, "landscape", [{ assetId: "img-0123456789abcdef", relativePath: "../capture/assets/images/img-0123456789abcdef.png", alt: "Product UI" }], [], {
      brandStyle: { accentColor: "rgb(225, 45, 80)", fontFamily: "Plus Jakarta Sans" },
      captionsData: { transcription: [{ tokens: [{ text: " Build", offsets: { from: 420, to: 700 } }, { text: " faster", offsets: { from: 910, to: 1200 } }] }] },
    });
    const html = await readFile(join(directory, composition.file), "utf8");
    assert.match(html, /#e12d50/);
    assert.match(html, /Plus Jakarta Sans/);
    assert.match(html, /visual-device-bar/);
    assert.match(html, /scene-progress-track/);
    assert.match(html, /kinetic-word-accent/);
    assert.match(html, /\.scene-scene-01 \.kinetic-word:nth-of-type\(1\)".*0\.42/);
    assert.match(html, /\.scene-scene-01 \.kinetic-word:nth-of-type\(2\)".*0\.91/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sound design builds sidechain-ducked bed with transition SFX cues and synthesizes WAV via ffmpeg", async () => {
  const scenes = [
    { id: "scene-01", startSeconds: 0, durationSeconds: 1.5, transition: "mask-reveal" },
    { id: "scene-02", startSeconds: 1.5, durationSeconds: 1.5, transition: "cut" },
  ];
  const graph = buildSoundDesignGraph(scenes, 3);
  assert.equal(graph.cueCount, 1);
  assert.match(graph.filterComplex, /sidechaincompress/);
  assert.match(graph.filterComplex, /adelay=1500\|1500/);

  const directory = await mkdtemp(join(tmpdir(), "video-factory-audio-design-"));
  const exec = (cmd, args) => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => { err += chunk.toString(); });
    child.once("error", rejectPromise);
    child.once("close", (code) => (code === 0 ? resolvePromise() : rejectPromise(new Error(err || `${cmd} exited ${code}`))));
  });
  try {
    const narrationPath = join(directory, "narration.wav");
    const musicPath = join(directory, "music-bed.wav");
    await exec("ffmpeg", ["-hide_banner", "-y", "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=24000:duration=2.5", "-c:a", "pcm_s16le", narrationPath]);
    const result = await generateSoundDesignBed({ scenes, narrationPath, musicPath, durationSeconds: 2.5, runCommand: exec });
    assert.equal(result.cueCount, 1);
    const info = await stat(musicPath);
    assert.ok(info.size > 10_000, "music-bed.wav should contain synthesized PCM audio");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
