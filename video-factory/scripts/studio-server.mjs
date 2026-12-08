import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/project.html", ["project.html", "text/html; charset=utf-8"]],
  ["/project.css", ["project.css", "text/css; charset=utf-8"]],
  ["/project.js", ["project.js", "text/javascript; charset=utf-8"]],
]);
const sourceAssets = new Map([
  ["surveyors-on-deck.jpg", "image/jpeg"],
  ["bqs-app-beingused-poster.webp", "image/webp"],
  ["jsx-4b9d80b8ae469a2-relative.jpg", "image/jpeg"],
  ["image-4.jpg", "image/jpeg"],
]);
const maxBodyBytes = 16 * 1024;
let renderProcess = null;
const videoOutputs = new Map([
  ["/output/aibqs-explainer-final.mp4", "aibqs-explainer-final.mp4"],
  ["/output/aibqs-explainer-vertical.mp4", "aibqs-explainer-vertical.mp4"],
  ["/output/aibqs-explainer-15s.mp4", "aibqs-explainer-15s.mp4"],
  ["/output/aibqs-explainer-15s-vertical.mp4", "aibqs-explainer-15s-vertical.mp4"],
]);

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(payload));
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw Object.assign(new Error("Request is too large."), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Send a valid JSON request."), { status: 400 });
  }
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

export async function createEditableComposition(root, sourceFile, scenes) {
  let html = await readFile(join(root, "compositions", sourceFile), "utf8");
  for (const [index, scene] of scenes.entries()) {
    const sceneId = `scene-${String(index + 1).padStart(2, "0")}`;
    const headingPattern = new RegExp(`(<h[12]\\b[^>]*data-scene-headline="${sceneId}"[^>]*>)[\\s\\S]*?(</h[12]>)`);
    if (!headingPattern.test(html)) throw new Error(`Missing editable headline target for ${sceneId} in ${sourceFile}.`);
    const headlineHtml = escapeHtml(scene.onScreen).replace(/\r?\n/g, "<br>");
    html = html.replace(headingPattern, (_match, openingTag, closingTag) => `${openingTag}${headlineHtml}${closingTag}`);
  }
  const generatedFile = `.render-${sourceFile}`;
  await writeFile(join(root, "compositions", generatedFile), html, "utf8");
  return `compositions/${generatedFile}`;
}

async function writeJsonAtomic(filePath, value) {
  const temporaryPath = `${filePath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temporaryPath, filePath);
}

function parseStoryboardScenes(markdown) {
  const tableScenes = markdown.split(/\r?\n/)
    .filter((line) => /^\|\s*\d+[–-]\d+s\s*\|/.test(line))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim().replace(/\*\*/g, "")))
    .filter((cells) => cells.length >= 5)
    .map(([time, scene, onScreen, visual, narration]) => ({ time, scene, onScreen, visual, narration }));
  if (tableScenes.length) return tableScenes;

  let cursor = 0;
  return markdown.split(/(?=^### Scene \d+:)/m)
    .filter((block) => /^### Scene \d+:/m.test(block))
    .map((block) => {
      const scene = block.match(/^### Scene \d+:\s*(.+)$/m)?.[1]?.trim() ?? "Scene";
      const duration = Number(block.match(/\*\s+\*\*Duration:\*\*\s*(\d+)\s*sec/i)?.[1] ?? 0);
      const getField = (label) => block.match(new RegExp(`\\*\\s+\\*\\*${label}:\\*\\*\\s*([\\s\\S]*?)(?=\\n\\*\\s+\\*\\*|\\n---|$)`, "i"))?.[1]
        ?.replace(/\s+/g, " ")
        .trim() ?? "";
      const result = {
        time: `${cursor}–${cursor + duration}s`,
        scene,
        onScreen: getField("On-Screen Copy"),
        visual: getField("Visual Direction"),
        narration: getField("Narration"),
      };
      cursor += duration;
      return result;
    })
    .filter((scene) => scene.narration);
}

function isSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.hostname === "127.0.0.1" && Number(parsedOrigin.port || 80) === Number(request.socket.localPort);
  } catch {
    return false;
  }
}

async function readAibqsReview(root) {
  const directory = join(root, "videos", "aibqs");
  const [brief, facts, storyboard] = await Promise.all([
    readFile(join(directory, "brief.json"), "utf8").then(JSON.parse),
    readFile(join(directory, "site-facts.json"), "utf8").then(JSON.parse),
    readFile(join(directory, "storyboard-ollama.md"), "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return readFile(join(directory, "storyboard.md"), "utf8");
    }),
  ]);
  let state = { status: "storyboard_ready", approved: false };
  try {
    state = JSON.parse(await readFile(join(directory, "render-state.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let headlineOverrides = [];
  try {
    headlineOverrides = JSON.parse(await readFile(join(directory, "storyboard-review.json"), "utf8")).scenes ?? [];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const scenes = parseStoryboardScenes(storyboard).map((scene, index) => ({
    ...scene,
    onScreen: headlineOverrides[index]?.onScreen ?? scene.onScreen,
  }));
  return {
    project: brief.projectName,
    sourceUrl: brief.sourceUrl,
    duration: "75 seconds",
    format: brief.format,
    prompt: brief.prompt,
    facts: facts.verifiedProductFacts,
    caveats: facts.numericAndTechnicalCaveats,
    scenes,
    storyboardStatus: storyboard.includes("Status: DRAFT") ? "Draft" : "Ready",
    pipelineVersion: 2,
    state,
  };
}

function startVideoRender(root, statePath, state, compositions) {
  const outputs = {
    landscapeBase: "renders/aibqs-explainer-base.mp4",
    landscape: "renders/aibqs-explainer-final.mp4",
    portraitBase: "renders/aibqs-explainer-vertical-base.mp4",
    portrait: "renders/aibqs-explainer-vertical.mp4",
    landscapeShort: "renders/aibqs-explainer-15s.mp4",
    portraitShort: "renders/aibqs-explainer-15s-vertical.mp4",
  };
  let recentOutput = "";
  const collect = (chunk) => { recentOutput = `${recentOutput}${chunk.toString()}`.slice(-8000); };
  const saveStage = async (stage) => writeJsonAtomic(statePath, { ...state, status: "rendering", stage });
  const run = async (command, args, stage) => {
    await saveStage(stage);
    recentOutput = "";
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(command, args, { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      renderProcess = child;
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.once("error", rejectPromise);
      child.once("close", (code, signal) => {
        if (code === 0) resolvePromise();
        else rejectPromise(new Error(recentOutput.trim().slice(-3000) || `${command} exited (${signal ?? code}).`));
      });
    });
  };
  const renderArgs = (composition, output) => [
    "-n", "10", "npm", "run", "render", "--", "--composition", composition,
    "--output", output, "--fps", "30", "--quality", "looks", "--workers", "1", "--no-browser-gpu",
  ];
  const finalizeArgs = (input, output, fontSize, marginV) => [
    "-n", "10", "ffmpeg", "-hide_banner", "-y", "-i", join(root, input),
    "-vf", `subtitles=${join(root, "assets", "audio", "aibqs", "narration.srt")}:force_style='FontName=DejaVu Sans,FontSize=${fontSize},PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BackColour=&H70000000,BorderStyle=3,Outline=3,Shadow=0,Alignment=2,MarginV=${marginV}'`,
    "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", join(root, output),
  ];
  const teaserArgs = (source, output) => [
    "-n", "10", "ffmpeg", "-hide_banner", "-y",
    "-ss", "0", "-t", "8.15", "-i", join(root, source),
    "-ss", "68.15", "-t", "6.85", "-i", join(root, source),
    "-filter_complex", "[0:v][0:a][1:v][1:a]concat=n=2:v=1:a=1[v][a]",
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", join(root, output),
  ];

  const pipeline = async () => {
    try {
      await run("nice", renderArgs(compositions.landscape, outputs.landscapeBase), "Rendering landscape master");
      await run("nice", finalizeArgs(outputs.landscapeBase, outputs.landscape, 28, 55), "Mastering landscape audio and captions");
      await run("nice", renderArgs(compositions.portrait, outputs.portraitBase), "Rendering native portrait composition");
      await run("nice", finalizeArgs(outputs.portraitBase, outputs.portrait, 42, 150), "Mastering portrait audio and captions");
      await run("nice", teaserArgs(outputs.landscape, outputs.landscapeShort), "Building landscape teaser");
      await run("nice", teaserArgs(outputs.portrait, outputs.portraitShort), "Building portrait teaser");
      for (const output of Object.values(outputs)) await stat(join(root, output));
      renderProcess = null;
      await writeJsonAtomic(statePath, {
        ...state,
        status: "rendered",
        stage: "complete",
        output: outputs.landscape,
        portraitOutput: outputs.portrait,
        outputs: [outputs.landscape, outputs.portrait, outputs.landscapeShort, outputs.portraitShort],
        baseOutput: outputs.landscapeBase,
        captions: "burned in from the corrected local Whisper transcript; font scaled per aspect ratio",
        audio: "AAC audio loudness-normalized to -16 LUFS integrated, -1.5 dBTP",
        music: "original ambient synthesis",
        finishedAt: new Date().toISOString(),
      });
    } catch (error) {
      renderProcess = null;
      await writeJsonAtomic(statePath, { ...state, status: "failed", stage: "failed", error: error.message, finishedAt: new Date().toISOString() })
        .catch((saveError) => console.error(`Could not save render failure: ${saveError.message}`));
    } finally {
      renderProcess = null;
      await Promise.all(Object.values(compositions).map((file) => unlink(join(root, file)).catch(() => {})));
    }
  };
  renderProcess = { status: "starting" };
  void pipeline();
}

function makeSlug(value) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 52) || "new-video";
}

function validateBrief(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(new Error("Brief must be a JSON object."), { status: 400 });
  }
  const urlValue = cleanText(body.url, 2048);
  const prompt = cleanText(body.prompt, 5000);
  const audience = cleanText(body.audience, 180);
  const requestedName = cleanText(body.projectName, 80);
  const format = body.format === "portrait" ? "portrait" : "landscape";

  let sourceUrl;
  try {
    sourceUrl = new URL(urlValue);
  } catch {
    throw Object.assign(new Error("Enter a complete website URL, including https://."), { status: 400 });
  }
  if (!["http:", "https:"].includes(sourceUrl.protocol) || !sourceUrl.hostname || sourceUrl.username || sourceUrl.password) {
    throw Object.assign(new Error("Use a public http:// or https:// website URL without embedded credentials."), { status: 400 });
  }
  if (sourceUrl.hostname === "localhost" || sourceUrl.hostname.endsWith(".localhost") || sourceUrl.hostname.endsWith(".local")) {
    throw Object.assign(new Error("Use a public website URL; local/private addresses are not supported for site capture."), { status: 400 });
  }
  if (!prompt) throw Object.assign(new Error("Add a short prompt describing the video you want."), { status: 400 });

  const inferredName = requestedName || sourceUrl.hostname.replace(/^www\./i, "").split(".")[0];
  return {
    projectName: inferredName,
    sourceUrl: sourceUrl.href,
    prompt,
    audience,
    format,
  };
}

async function createUniqueProjectFolder(videosRoot, preferredName) {
  await mkdir(videosRoot, { recursive: true });
  const baseSlug = makeSlug(preferredName);
  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    const slug = suffix === 1 ? baseSlug : `${baseSlug}-${suffix}`;
    const directory = join(videosRoot, slug);
    try {
      await mkdir(directory);
      return { slug, directory };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not find an unused project folder name.");
}

export function createStudioServer({ root = projectRoot, videosRoot = join(root, "videos") } = {}) {
  const server = createServer(async (request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && requestUrl.pathname === "/project/aibqs") {
      const content = await readFile(join(root, "studio", "project.html"));
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      });
      return response.end(content);
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/health") {
      return sendJson(response, 200, { ok: true, service: "video-factory-studio" });
    }

    if (request.method === "GET" && requestUrl.pathname.startsWith("/source-assets/")) {
      const fileName = requestUrl.pathname.slice("/source-assets/".length);
      const contentType = sourceAssets.get(fileName);
      if (!contentType) return sendJson(response, 404, { ok: false, error: "Source asset not found." });
      try {
        const content = await readFile(join(root, "capture", "aibqs", "assets", fileName));
        response.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" });
        return response.end(content);
      } catch {
        return sendJson(response, 404, { ok: false, error: "Captured source asset is unavailable." });
      }
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/project/aibqs") {
      try {
        return sendJson(response, 200, await readAibqsReview(root));
      } catch (error) {
        return sendJson(response, 404, { ok: false, error: `Could not load the saved project: ${error.message}` });
      }
    }

    if (request.method === "GET" && videoOutputs.has(requestUrl.pathname)) {
      const fileName = videoOutputs.get(requestUrl.pathname);
      const outputPath = join(root, "renders", fileName);
      try {
        const info = await stat(outputPath);
        response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": info.size, "Content-Disposition": `attachment; filename=${fileName}`, "X-Content-Type-Options": "nosniff" });
        return createReadStream(outputPath).pipe(response);
      } catch {
        return sendJson(response, 404, { ok: false, error: "The MP4 is not ready yet." });
      }
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/project/aibqs/storyboard") {
      if (!isSameOrigin(request)) return sendJson(response, 403, { ok: false, error: "Cross-origin requests are not allowed." });
      try {
        const body = await readJsonBody(request);
        if (!Array.isArray(body.scenes) || body.scenes.length !== 8) {
          return sendJson(response, 400, { ok: false, error: "Submit all eight storyboard headlines." });
        }
        const scenes = body.scenes.map((scene, index) => {
          const onScreen = cleanText(scene?.onScreen, 80);
          if (!onScreen) throw Object.assign(new Error(`Scene ${index + 1} needs an on-screen headline.`), { status: 400 });
          return { onScreen };
        });
        const directory = join(root, "videos", "aibqs");
        const updatedAt = new Date().toISOString();
        await writeJsonAtomic(join(directory, "storyboard-review.json"), { scenes, updatedAt });
        await writeJsonAtomic(join(directory, "render-state.json"), {
          status: "storyboard_ready",
          approved: false,
          pipelineVersion: 2,
          storyboardUpdatedAt: updatedAt,
        });
        return sendJson(response, 200, { ok: true, saved: true, approved: false, updatedAt });
      } catch (error) {
        return sendJson(response, error.status ?? 500, { ok: false, error: error.message });
      }
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/project/aibqs/generate") {
      if (!isSameOrigin(request)) return sendJson(response, 403, { ok: false, error: "Cross-origin requests are not allowed." });
      try {
        const body = await readJsonBody(request);
        if (body.approved !== true) return sendJson(response, 400, { ok: false, error: "Review the storyboard and explicitly approve it before generating." });
        if (renderProcess) return sendJson(response, 409, { ok: false, error: "A video render is already running." });
        const project = await readAibqsReview(root);
        if (project.scenes.length !== 8) return sendJson(response, 400, { ok: false, error: "Expected the reviewed eight-scene storyboard before rendering." });
        await stat(join(root, "compositions", "aibqs-explainer.html"));
        await stat(join(root, "compositions", "aibqs-explainer-vertical.html"));
        const compositions = {
          landscape: await createEditableComposition(root, "aibqs-explainer.html", project.scenes),
          portrait: await createEditableComposition(root, "aibqs-explainer-vertical.html", project.scenes),
        };
        const statePath = join(root, "videos", "aibqs", "render-state.json");
        const currentState = {
          status: "rendering",
          approved: true,
          approvedAt: new Date().toISOString(),
          approvedThrough: "local storyboard review UI",
          duration: project.duration,
          format: project.format,
          pipelineVersion: project.pipelineVersion,
        };
        await writeJsonAtomic(statePath, currentState);
        startVideoRender(root, statePath, currentState, compositions);
        return sendJson(response, 202, { ok: true, status: "rendering", message: "Storyboard approved. Rendering the MP4 now." });
      } catch (error) {
        return sendJson(response, 500, { ok: false, error: error.message });
      }
    }

    if (request.method === "POST" && !isSameOrigin(request)) {
      return sendJson(response, 403, { ok: false, error: "Cross-origin requests are not allowed." });
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/brief") {
      try {
        const body = await readJsonBody(request);
        const brief = validateBrief(body);
        const { slug, directory } = await createUniqueProjectFolder(videosRoot, brief.projectName);
        const savedBrief = {
          ...brief,
          createdAt: new Date().toISOString(),
          status: "brief_saved",
          approvalRequired: true,
        };
        await writeFile(join(directory, "brief.json"), `${JSON.stringify(savedBrief, null, 2)}\n`, { flag: "wx" });
        return sendJson(response, 201, {
          ok: true,
          project: slug,
          briefPath: `videos/${slug}/brief.json`,
          next: "This brief is saved locally. Site capture, fact review, and storyboard generation are separate steps and are not yet connected for new projects.",
        });
      } catch (error) {
        return sendJson(response, error.status ?? 500, { ok: false, error: error.message });
      }
    }

    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET, POST", "Content-Type": "text/plain; charset=utf-8" });
      return response.end("Method not allowed");
    }

    const asset = publicFiles.get(requestUrl.pathname);
    if (!asset) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return response.end("Not found");
    }
    try {
      const content = await readFile(join(root, "studio", asset[0]));
      response.writeHead(200, {
        "Content-Type": asset[1],
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      });
      response.end(content);
    } catch {
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Could not load the studio UI.");
    }
  });
  return server;
}

async function main() {
  const port = Number(process.env.STUDIO_PORT ?? 4173);
  const host = "127.0.0.1";
  const server = createStudioServer();
  server.listen(port, host, () => {
    console.log(`Video Factory brief UI: http://${host}:${port}`);
    console.log("Bound to loopback only. Briefs are saved under videos/<project>/brief.json.");
    console.log("Brief intake and storyboard review are local. Video rendering starts only after explicit approval and does not call Ollama.");
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Could not start studio: ${error.message}`);
    process.exitCode = 1;
  });
}
