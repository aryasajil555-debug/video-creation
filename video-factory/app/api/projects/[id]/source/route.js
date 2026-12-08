import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory, readProject, saveProject, stageState } from "../../../../../lib/projects.mjs";
import { isSameOrigin } from "../../../../../lib/security.mjs";

export const runtime = "nodejs";

export async function GET(_request, context) {
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const project = await readProject(id);
    const sourcePath = join(projectDirectory(id), "capture", "extracted", "visible-text.txt");
    const text = (await readFile(sourcePath, "utf8")).slice(0, 40_000);
    return NextResponse.json({ text, truncated: text.length === 40_000, sourceUrl: project.brief.url }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Captured page text is not available yet." }, { status: 404 });
  }
}

export async function PATCH(request, context) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const body = await request.json();
    if (body.reviewed !== true) return NextResponse.json({ error: "Confirm that you reviewed the captured page text." }, { status: 400 });
    const project = await readProject(id);
    if (project.stages.capture.status !== "complete") return NextResponse.json({ error: "Capture must complete before source review." }, { status: 409 });
    project.stages.source_review = stageState("complete", "You reviewed the captured page text.");
    project.stages.storyboard = stageState("ready", "Source reviewed. Ready to draft the storyboard.");
    project.activeStage = "storyboard";
    project.status = "ready";
    await saveProject(project);
    return NextResponse.json({ project });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not save source review." }, { status: 400 });
  }
}
