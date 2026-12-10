import { spawn } from "node:child_process";
import { mkdir, appendFile, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory, readProject, resolveNpx, saveProject, stageState, videosRoot } from "../../../../../lib/projects.mjs";
import { isSameOrigin } from "../../../../../lib/security.mjs";

export const runtime = "nodejs";

const activeCaptures = new Set();
const projectRoot = process.cwd();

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
    if (project.stages.capture.status === "failed") await rm(captureDir, { recursive: true, force: true });
    await mkdir(jobsDir, { recursive: true });
    const logPath = join(jobsDir, "capture.log");
    await appendFile(logPath, `\n--- Capture started ${new Date().toISOString()} ---\n`);
    project.activeStage = "capture";
    project.status = "running";
    project.stages.capture = stageState("running", "Capturing the submitted public website.");
    project.stages.source_review = stageState("waiting", "Review capture results when the site capture finishes.");
    await saveProject(project);
    activeCaptures.add(id);

    const output = relative(projectRoot, captureDir);
    const npx = resolveNpx(["--yes", "hyperframes@0.10.18", "capture", project.brief.url, "--json", "--skip-vision", "--max-screenshots", "15", "--timeout", "60000", "--capture-budget", "60000", "--output", output]);
    const child = spawn(npx.command, npx.args, {
      cwd: projectRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const record = (chunk) => { void appendFile(logPath, chunk.toString()).catch(() => {}); };
    let launchErrored = false;
    child.stdout.on("data", record);
    child.stderr.on("data", record);
    child.once("error", async (error) => {
      launchErrored = true;
      activeCaptures.delete(id);
      const current = await readProject(id).catch(() => null);
      if (!current) return;
      current.status = "failed";
      current.stages.capture = stageState("failed", `Could not launch the capture tool: ${error.message}`);
      await saveProject(current).catch(() => {});
    });
    child.once("close", async (code, signal) => {
      if (launchErrored) return;
      activeCaptures.delete(id);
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
        current.stages.capture = stageState("failed", log.slice(-1500).trim() || `Capture stopped (${signal ?? code}).`);
      }
      await saveProject(current).catch(() => {});
    });
    return NextResponse.json({ ok: true, stage: "capture", status: "running" }, { status: 202 });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not start site capture." }, { status: 400 });
  }
}
