import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isProjectId, makeProjectId, stageDefinitions } from "../lib/projects.mjs";
import { normalizeStructuredStoryboard, parseStoryboard } from "../lib/storyboard.mjs";
import { countWords, getFailedNarrationDetails, getSuggestedWordLimit, suggestShorterNarration, validateNarrationSuggestion } from "../lib/narration-suggestion.mjs";
import { getOllamaConfig } from "../lib/ollama-config.mjs";
import { alignStoryboardToNarration, getNarrationRetrySpeed, writeComposition } from "./project-pipeline.mjs";

test("generic project IDs are path-safe and unique enough for local projects", () => {
  const id = makeProjectId("A sample project with spaces");
  assert.match(id, /^a-sample-project-with-spaces-[a-f0-9-]{8}$/);
  assert.equal(isProjectId(id), true);
  assert.equal(isProjectId("../aibqs"), false);
  assert.equal(isProjectId("UpperCase"), false);
});

test("generic workflow exposes the expected resumable stages", () => {
  assert.deepEqual(stageDefinitions.map((stage) => stage.id), [
    "brief", "capture", "source_review", "storyboard", "approval", "media", "render", "quality", "export",
  ]);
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
  const valid = normalizeStructuredStoryboard({ scenes: [
    { title: "Start", durationSeconds: 6, onScreen: "Start here.", visual: "Simple shapes.", narration: "Start here." },
    { title: "Finish", durationSeconds: 9, onScreen: "Continue.", visual: "A closing card.", narration: "Continue." },
  ] }, { targetDurationSeconds: 15 });
  assert.equal(valid.totalDurationSeconds, 15);
  assert.throws(() => normalizeStructuredStoryboard({ scenes: [{ title: "Broken", durationSeconds: 15, onScreen: "Copy", visual: "Only." }] }), /narration/);
  assert.throws(() => normalizeStructuredStoryboard({ scenes: valid.scenes }, { targetDurationSeconds: 30 }), /30s/);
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
      scenes: [{ id: "scene-01", title: "A title", startSeconds: 0, durationSeconds: 15, onScreen: "Start <here>", visual: "Use a neutral shape.", narration: "A line of narration." }],
    }, [18.5]);
    const composition = await writeComposition(directory, {
      ...alignedStoryboard,
    }, "portrait");
    const html = await readFile(join(directory, composition.file), "utf8");
    assert.equal(composition.width, 1080);
    assert.equal(composition.height, 1920);
    assert.equal(alignedStoryboard.totalDurationSeconds, 15.7);
    assert.match(html, /data-duration="15\.7"/);
    assert.match(html, /Start &lt;here&gt;/);
    assert.match(html, /\.\.\/audio\/narration\.wav/);
    assert.match(html, /\.\.\/audio\/music-bed\.wav/);
    assert.doesNotMatch(html, /A clean title card with a simple geometric pattern/);
    assert.doesNotMatch(html, /aibqs|Space BQS/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
