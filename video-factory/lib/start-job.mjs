import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { projectDirectory, readProject, saveProject, stageState } from "./projects.mjs";

const projectRoot = process.cwd();
const running = new Set();

async function needsGeneratedClips(id) {
  try {
    const storyboard = JSON.parse(await readFile(resolve(projectDirectory(id), "storyboard.json"), "utf8"));
    return storyboard.scenes?.some((scene) => scene.visualMode === "generated-video") === true;
  } catch { return false; }
}

export async function startProjectJob(id, action) {
  if (!["media", "render", "pipeline", "clips"].includes(action)) throw Object.assign(new Error("Unknown project job."), { status: 400 });
  const key = `${id}:${action}`;
  if (running.has(key)) throw Object.assign(new Error("This stage is already running."), { status: 409 });
  const project = await readProject(id);
  if (project.status === "running") throw Object.assign(new Error("Another project stage is running."), { status: 409 });
  if (project.approvedRevision !== project.storyboardRevision) throw Object.assign(new Error("Approve the current storyboard revision before continuing."), { status: 409 });
  if (["media", "pipeline", "clips", "render"].includes(action) && project.stages.approval.status !== "complete") throw Object.assign(new Error("Approve the storyboard first."), { status: 409 });
  if (action === "clips" && project.stages.media.status !== "complete") throw Object.assign(new Error("Prepare narration and captions before generating scene footage."), { status: 409 });
  const generatedClipsRequired = await needsGeneratedClips(id);
  if (action === "clips" && !generatedClipsRequired) throw Object.assign(new Error("Choose AI-generated video for at least one scene before generating clips."), { status: 409 });
  if (action === "render" && generatedClipsRequired && project.stages.footage.status !== "complete") throw Object.assign(new Error("Review and approve generated clips before rendering."), { status: 409 });

  const stage = action === "clips"
    ? "footage"
    : action === "render"
      ? "render"
      : action === "pipeline" && project.stages.media.status === "complete"
        ? generatedClipsRequired && project.stages.footage.status !== "complete" ? "footage" : "render"
        : "media";
  project.activeStage = stage;
  project.status = "running";
  project.stages[stage] = stageState("running", stage === "media"
    ? "Preparing local narration and captions."
    : stage === "footage"
      ? "Preparing the approved scene prompts for local ComfyUI generation."
      : "Rendering requested formats and checking the output files.");
  if (stage === "footage") {
    project.approvedGeneratedSceneIds = [];
    project.approvedGeneratedRevision = null;
    project.outputs = [];
    project.stages.render = stageState("waiting", "Waiting for generated clips to be reviewed.");
    project.stages.quality = stageState("waiting", "Waiting for rendered output.");
    project.stages.export = stageState("waiting", "Waiting for quality checks.");
  }
  await saveProject(project);
  running.add(key);
  const workerAction = action === "clips" ? "clips" : action;
  const child = spawn(process.execPath, [resolve(projectRoot, "scripts", "project-pipeline.mjs"), workerAction, id], {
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
