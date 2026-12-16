import { spawn } from "node:child_process";
import { mkdir, appendFile, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory, readProject, saveProject, stageState, videosRoot } from "../../../../../lib/projects.mjs";
import { isSameOrigin } from "../../../../../lib/security.mjs";

export const runtime = "nodejs";

const activeCaptures = new Set();
const projectRoot = process.cwd();
const captureTimeoutMs = 70_000;

export async function POST(_request, context) {
  if (!isSameOrigin(_request)) return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  if (activeCaptures.has(id)) return NextResponse.json({ error: "Site capture is already running." }, { status: 409 });

  try {
    const project = await readProject(id);
    if (!project.brief?.url) return NextResponse.json({ error: "Project is missing its website URL." }, { status: 400 });
    const directory = projectDirectory(id);
    const captureDir = join(directory, "capture");
    const jobsDir = join(directory, "jobs");
    await rm(captureDir, { recursive: true, force: true });
    await mkdir(jobsDir, { recursive: true });
    const logPath = join(jobsDir, "capture.log");
    await appendFile(logPath, `\n--- Capture started ${new Date().toISOString()} ---\n`);
    project.activeStage = "capture";
    project.status = "running";
    project.stages.capture = stageState("running", "Capturing the submitted public website.");
    project.stages.source_review = stageState("waiting", "Review capture results when the site capture finishes.");
    project.stages.storyboard = stageState("waiting", "Waiting for the refreshed source review.");
    project.stages.approval = stageState("waiting", "A new storyboard revision must be approved.");
    project.stages.media = stageState("waiting", "Waiting for the refreshed storyboard approval.");
    project.stages.footage = stageState("waiting", "Waiting for the refreshed storyboard and narration timeline.");
    project.stages.render = stageState("waiting", "Waiting for synchronized media.");
    project.stages.quality = stageState("waiting", "Waiting for rendered output.");
    project.stages.export = stageState("waiting", "Waiting for quality checks.");
    project.approvedRevision = null;
    project.storyboardRevision = 0;
    project.approvedGeneratedSceneIds = [];
    project.approvedGeneratedRevision = null;
    project.selectedAssetIds = [];
    project.outputs = [];
    await saveProject(project);
    activeCaptures.add(id);

    const python = process.env.CAPTURE_PYTHON || join(projectRoot, ".venv-capture", "bin", "python");
    const child = spawn(/*turbopackIgnore: true*/ python, [join(projectRoot, "scripts", "capture_site.py"), project.brief.url, project.brief.prompt, captureDir], {
      cwd: projectRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let launchErrored = false;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      const forceKill = setTimeout(() => child.kill("SIGKILL"), 5000);
      forceKill.unref();
    }, captureTimeoutMs);
    timeout.unref();
    let stdoutBuffer = "";
    let progressWrites = Promise.resolve();
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      void appendFile(logPath, text).catch(() => {});
      stdoutBuffer += text;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        const progress = line.match(/^CAPTURE_PROGRESS\s+(.+)$/);
        if (!progress) continue;
        progressWrites = progressWrites.then(async () => {
          const current = await readProject(id).catch(() => null);
          if (!current || current.stages.capture.status !== "running") return;
          current.stages.capture = stageState("running", progress[1].slice(0, 240));
          await saveProject(current);
        }).catch(() => {});
      }
    });
    child.stderr.on("data", (chunk) => { void appendFile(logPath, chunk.toString()).catch(() => {}); });
    child.once("error", async (error) => {
      launchErrored = true;
      clearTimeout(timeout);
      activeCaptures.delete(id);
      const current = await readProject(id).catch(() => null);
      if (!current) return;
      current.status = "failed";
      current.stages.capture = stageState("failed", `Could not launch the capture tool: ${error.message}`);
      await saveProject(current).catch(() => {});
    });
    child.once("close", async (code, signal) => {
      if (launchErrored) return;
      clearTimeout(timeout);
      activeCaptures.delete(id);
      await progressWrites;
      const current = await readProject(id).catch(() => null);
      if (!current) return;
      if (code === 0) {
        current.status = "needs_review";
        current.activeStage = "source_review";
        current.stages.capture = stageState("complete", "Website capture completed.", { path: relative(videosRoot, captureDir) });
        current.stages.source_review = stageState("needs_review", "Review captured page text and media before drafting a storyboard.");
      } else {
        const log = await import("node:fs/promises").then(({ readFile }) => readFile(logPath, "utf8")).catch(() => "");
        current.status = "failed";
        current.stages.capture = stageState("failed", timedOut ? "Website capture exceeded its 70-second time limit. Try again; the capture is limited to three pages." : log.slice(-1500).trim() || `Capture stopped (${signal ?? code}).`);
      }
      await saveProject(current).catch(() => {});
    });
    return NextResponse.json({ ok: true, stage: "capture", status: "running" }, { status: 202 });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not start site capture." }, { status: 400 });
  }
}
