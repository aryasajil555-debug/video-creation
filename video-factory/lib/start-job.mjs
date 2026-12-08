import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { projectDirectory, readProject, saveProject, stageState } from "./projects.mjs";

const projectRoot = process.cwd();
const running = new Set();

export async function startProjectJob(id, action) {
  const key = `${id}:${action}`;
  if (running.has(key)) throw Object.assign(new Error("This stage is already running."), { status: 409 });
  const project = await readProject(id);
  if (project.status === "running") throw Object.assign(new Error("Another project stage is running."), { status: 409 });
  if (project.approvedRevision !== project.storyboardRevision) throw Object.assign(new Error("Approve the current storyboard revision before continuing."), { status: 409 });
  if (["media", "pipeline"].includes(action) && project.stages.approval.status !== "complete") throw Object.assign(new Error("Approve the storyboard first."), { status: 409 });
  if (["render", "pipeline"].includes(action) && project.stages.media.status !== "complete" && project.stages.approval.status !== "complete") throw Object.assign(new Error("Approve the storyboard before generating media."), { status: 409 });

  const stage = action === "render" || (action === "pipeline" && project.stages.media.status === "complete") ? "render" : "media";
  project.activeStage = stage;
  project.status = "running";
  project.stages[stage] = stageState("running", stage === "media" ? "Preparing local narration and captions." : "Rendering requested formats and checking the output files.");
  await saveProject(project);
  running.add(key);
  const child = spawn(process.execPath, [resolve(projectRoot, "scripts", "project-pipeline.mjs"), action, id], {
    cwd: projectRoot,
    env: process.env,
    stdio: "ignore",
    detached: false,
  });
  child.once("error", async (error) => {
    running.delete(key);
    const current = await readProject(id).catch(() => null);
    if (!current) return;
    current.status = "failed";
    current.stages[stage] = stageState("failed", `Could not launch the ${action} worker: ${error.message}`);
    await saveProject(current).catch(() => {});
  });
  child.once("close", () => running.delete(key));
  return { status: "running", stage };
}
