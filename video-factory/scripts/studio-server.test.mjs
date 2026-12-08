import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createEditableComposition, createStudioServer } from "./studio-server.mjs";

let root;
let baseUrl;
let server;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "video-factory-studio-"));
  await mkdir(join(root, "studio"));
  await mkdir(join(root, "videos", "aibqs"), { recursive: true });
  await mkdir(join(root, "compositions"));
  await mkdir(join(root, "capture", "aibqs", "assets"), { recursive: true });
  await writeFile(join(root, "studio", "index.html"), "<!doctype html><title>Studio Test</title>");
  await writeFile(join(root, "studio", "project.html"), "<!doctype html><title>Storyboard review</title>");
  await writeFile(join(root, "capture", "aibqs", "assets", "surveyors-on-deck.jpg"), "test-image");
  const headlineTargets = Array.from({ length: 8 }, (_, index) => `<h2 data-scene-headline="scene-${String(index + 1).padStart(2, "0")}">Original ${index + 1}</h2>`).join("\n");
  await writeFile(join(root, "compositions", "aibqs-explainer.html"), `<!doctype html>${headlineTargets}`);
  await writeFile(join(root, "videos", "aibqs", "brief.json"), JSON.stringify({ projectName: "aibqs", sourceUrl: "https://aibqs.com/", format: "landscape", prompt: "Space BQS explainer" }));
  await writeFile(join(root, "videos", "aibqs", "site-facts.json"), JSON.stringify({ verifiedProductFacts: ["Offline capture"], numericAndTechnicalCaveats: ["Sample values are illustrative"] }));
  const scenes = Array.from({ length: 8 }, (_, index) => {
    const starts = [0, 8, 17, 27, 36, 46, 55, 64];
    const ends = [8, 17, 27, 36, 46, 55, 64, 75];
    return `| ${starts[index]}–${ends[index]}s | Scene ${index + 1} | Copy ${index + 1} | Visual ${index + 1} | Voice ${index + 1} |`;
  }).join("\n");
  await writeFile(join(root, "videos", "aibqs", "storyboard.md"), `# Test storyboard\n\n> Status: DRAFT.\n\n| Time | Scene | On-screen copy | Visual direction | Narration |\n|---|---|---|---|---|\n${scenes}\n`);
  const ollamaScenes = Array.from({ length: 8 }, (_, index) => `### Scene ${index + 1}: Model Scene ${index + 1}\n* **Duration:** 8 sec\n* **Visual Direction:** Model visual ${index + 1}\n* **On-Screen Copy:** Model copy ${index + 1}\n* **Narration:** Model voice ${index + 1}`).join("\n\n");
  await writeFile(join(root, "videos", "aibqs", "storyboard-ollama.md"), `# Draft\n\n> Status: DRAFT\n\n${ollamaScenes}\n`);
  server = createStudioServer({ root, videosRoot: join(root, "videos") });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  if (root) await rm(root, { recursive: true, force: true });
});

test("serves the local UI with a restrictive content security policy", async () => {
  const response = await fetch(baseUrl);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy"), /default-src 'self'/);
  assert.match(await response.text(), /Studio Test/);
});

test("serves the project review screen and returns its storyboard facts", async () => {
  const page = await fetch(`${baseUrl}/project/aibqs`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Storyboard review/);
  const response = await fetch(`${baseUrl}/api/project/aibqs`);
  const project = await response.json();
  assert.equal(response.status, 200);
  assert.equal(project.scenes.length, 8);
  assert.equal(project.scenes[0].scene, "Model Scene 1");
  assert.equal(project.scenes[7].narration, "Model voice 8");
  assert.equal(project.facts[0], "Offline capture");
  assert.equal(project.caveats[0], "Sample values are illustrative");
});

test("serves only allowlisted captured source assets", async () => {
  const image = await fetch(`${baseUrl}/source-assets/surveyors-on-deck.jpg`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/jpeg");
  assert.equal(await image.text(), "test-image");
  const unknown = await fetch(`${baseUrl}/source-assets/anything-else.jpg`);
  assert.equal(unknown.status, 404);
});

test("saves reviewed headlines, exposes them to the UI, and resets prior approval", async () => {
  const headlines = Array.from({ length: 8 }, (_, index) => ({ onScreen: `Revised headline ${index + 1}` }));
  const response = await fetch(`${baseUrl}/api/project/aibqs/storyboard`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scenes: headlines }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).approved, false);
  const projectResponse = await fetch(`${baseUrl}/api/project/aibqs`);
  const project = await projectResponse.json();
  assert.equal(project.scenes[0].onScreen, "Revised headline 1");
  assert.equal(project.state.status, "storyboard_ready");
  assert.equal(project.state.approved, false);
});

test("rejects empty or incomplete headline edits", async () => {
  const response = await fetch(`${baseUrl}/api/project/aibqs/storyboard`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scenes: [{ onScreen: "" }] }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /all eight/);
});

test("injects escaped reviewed headlines into a render-only composition copy", async () => {
  const scenes = Array.from({ length: 8 }, (_, index) => ({ onScreen: index === 0 ? "Safe <headline>\n& proof" : `Headline ${index + 1}` }));
  const generatedPath = await createEditableComposition(root, "aibqs-explainer.html", scenes);
  const generated = await readFile(join(root, generatedPath), "utf8");
  assert.match(generated, /Safe &lt;headline&gt;<br>&amp; proof/);
  assert.match(generated, /Headline 2/);
  const source = await readFile(join(root, "compositions", "aibqs-explainer.html"), "utf8");
  assert.match(source, /Original 1/);
});

test("requires explicit storyboard approval before generation", async () => {
  const response = await fetch(`${baseUrl}/api/project/aibqs/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ approved: false }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /explicitly approve/);
});

test("saves a brief locally without contacting Ollama", async () => {
  const response = await fetch(`${baseUrl}/api/brief`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: "https://www.example.com/product",
      prompt: "Introduce the product to new customers.",
      audience: "New customers",
      projectName: "Example Product",
      format: "portrait",
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 201);
  assert.equal(result.briefPath, "videos/example-product/brief.json");
  assert.match(result.next, /not yet connected/);
  const saved = JSON.parse(await readFile(join(root, result.briefPath), "utf8"));
  assert.equal(saved.sourceUrl, "https://www.example.com/product");
  assert.equal(saved.prompt, "Introduce the product to new customers.");
  assert.equal(saved.format, "portrait");
  assert.equal(saved.approvalRequired, true);
});

test("uses a unique project folder instead of overwriting prior briefs", async () => {
  const response = await fetch(`${baseUrl}/api/brief`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://example.com", prompt: "A second brief.", projectName: "Example Product" }),
  });
  const result = await response.json();
  assert.equal(response.status, 201);
  assert.equal(result.briefPath, "videos/example-product-2/brief.json");
});

test("rejects local URLs and missing prompts", async () => {
  for (const payload of [
    { url: "http://localhost:3000", prompt: "Make a video." },
    { url: "https://example.com", prompt: "  " },
  ]) {
    const response = await fetch(`${baseUrl}/api/brief`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).ok, false);
  }
});
