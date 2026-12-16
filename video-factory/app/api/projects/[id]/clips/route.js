import { realpath, readFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory, readProject, saveProject, stageState } from "../../../../../lib/projects.mjs";
import { isSameOrigin } from "../../../../../lib/security.mjs";
import { startProjectJob } from "../../../../../lib/start-job.mjs";
import { passesVisualQualityGate } from "../../../../../lib/visual-relevance.mjs";

export const runtime = "nodejs";

export async function POST(request, context) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const result = await startProjectJob(id, "clips");
    return NextResponse.json({ ok: true, ...result, message: "ComfyUI clip generation started. You can review each result before rendering." }, { status: 202 });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not start ComfyUI clip generation." }, { status: error.status || 400 });
  }
}

export async function PATCH(request, context) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const body = await request.json();
    if (body.action !== "approve" || !Array.isArray(body.sceneIds)) return NextResponse.json({ error: "Choose approve and provide the generated scene IDs to use." }, { status: 400 });
    const project = await readProject(id);
    if (project.approvedRevision !== project.storyboardRevision || project.stages.approval.status !== "complete") {
      return NextResponse.json({ error: "Approve the current storyboard revision before approving its generated clips." }, { status: 409 });
    }
    const directory = projectDirectory(id);
    const storyboard = JSON.parse(await readFile(join(directory, "storyboard.json"), "utf8"));
    const manifest = JSON.parse(await readFile(join(directory, "assets", "generated", "manifest.json"), "utf8"));
    if (manifest.revision !== project.approvedRevision || project.stages.footage.status !== "needs_review") {
      return NextResponse.json({ error: "Generated clips are stale or have already been reviewed. Regenerate clips for the approved revision." }, { status: 409 });
    }
    const generatedSceneIds = new Set(storyboard.scenes.filter((scene) => scene.visualMode === "generated-video").map((scene) => scene.id));
    const failedClips = (manifest.clips || []).filter((clip) => generatedSceneIds.has(clip.sceneId) && !passesVisualQualityGate(clip));
    if (failedClips.length) {
      const details = failedClips.map((clip) => `${clip.sceneId}: ${clip.visualRelevance?.motionCheck?.reason || clip.visualRelevance?.reason || "visual validation unavailable"}`).join(" ");
      return NextResponse.json({ error: `Cannot approve failed AI footage. Regenerate or revise these scene(s): ${details}`.slice(0, 1800) }, { status: 409 });
    }
    const availableSceneIds = new Set((manifest.clips || []).map((clip) => clip.sceneId));
    const sceneIds = [...new Set(body.sceneIds.filter((sceneId) => typeof sceneId === "string" && generatedSceneIds.has(sceneId) && availableSceneIds.has(sceneId)))];
    if (sceneIds.length !== new Set(body.sceneIds).size) return NextResponse.json({ error: "One or more selected clips do not belong to this approved storyboard revision." }, { status: 400 });
    if (sceneIds.length !== generatedSceneIds.size || [...generatedSceneIds].some((sceneId) => !sceneIds.includes(sceneId))) {
      return NextResponse.json({ error: "Every generated-video scene needs an explicitly reviewed clip. Change its visual source in the storyboard if it should not use generated footage." }, { status: 400 });
    }
    const generatedRoot = await realpath(join(directory, "assets", "generated"));
    for (const clip of manifest.clips.filter((item) => sceneIds.includes(item.sceneId))) {
      if (!/^assets\/generated\/scene-\d{2}-r\d+-[a-f0-9]{8}\.mp4$/.test(clip.path || "")) return NextResponse.json({ error: "A selected clip has an invalid project path." }, { status: 400 });
      const file = await realpath(resolve(directory, clip.path));
      const info = await stat(file);
      if (!file.startsWith(`${generatedRoot}${sep}`) || !info.isFile() || info.size > 200 * 1024 * 1024) return NextResponse.json({ error: "A selected clip is missing or outside this project." }, { status: 400 });
    }
    project.approvedGeneratedSceneIds = sceneIds;
    project.approvedGeneratedRevision = project.approvedRevision;
    project.stages.footage = stageState("complete", sceneIds.length
      ? `Approved all ${sceneIds.length} generated scene clip${sceneIds.length === 1 ? "" : "s"} after review.`
      : "No generated-video scenes were present.", {
      revision: manifest.revision,
      clips: manifest.clips.map((clip) => ({ ...clip, approved: sceneIds.includes(clip.sceneId) })),
    });
    project.stages.render = stageState("ready", "Generated clips have been reviewed. Render the selected aspect ratios.");
    project.activeStage = "render";
    project.status = "ready";
    project.outputs = [];
    await saveProject(project);
    return NextResponse.json({ project, message: "Clip review saved. Final rendering is now available." });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not approve generated clips." }, { status: 400 });
  }
}
