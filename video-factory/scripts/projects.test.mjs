import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isProjectId, makeProjectId, stageDefinitions } from "../lib/projects.mjs";
import { normalizeStructuredStoryboard, parseStoryboard } from "../lib/storyboard.mjs";
import { validateSceneSpeechDuration, writeComposition } from "./project-pipeline.mjs";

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

test("rejects narration that cannot fit a scene instead of truncating it", () => {
  const scene = { durationSeconds: 5 };
  assert.equal(validateSceneSpeechDuration(scene, 5.5), true);
  assert.throws(() => validateSceneSpeechDuration(scene, 53.3), /53\.3 seconds.*5-second scene/);
});

test("generic composition generation uses requested profile and project-owned media only", async () => {
  const directory = await mkdtemp(join(tmpdir(), "video-factory-composition-"));
  try {
    const composition = await writeComposition(directory, {
      totalDurationSeconds: 15,
      projectName: "Neutral demo",
      scenes: [{ id: "scene-01", title: "A title", startSeconds: 0, durationSeconds: 15, onScreen: "Start <here>", visual: "Use a neutral shape.", narration: "A line of narration." }],
    }, "portrait");
    const html = await readFile(join(directory, composition.file), "utf8");
    assert.equal(composition.width, 1080);
    assert.equal(composition.height, 1920);
    assert.match(html, /Start &lt;here&gt;/);
    assert.match(html, /\.\.\/audio\/narration\.wav/);
    assert.match(html, /\.\.\/audio\/music-bed\.wav/);
    assert.doesNotMatch(html, /A clean title card with a simple geometric pattern/);
    assert.doesNotMatch(html, /aibqs|Space BQS/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
