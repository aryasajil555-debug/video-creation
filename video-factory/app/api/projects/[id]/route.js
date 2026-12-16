import { NextResponse } from "next/server";
import { isProjectId, projectDirectory, readProject, saveProject, stageState } from "../../../../lib/projects.mjs";
import { isSameOrigin } from "../../../../lib/security.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const runtime = "nodejs";

export async function GET(_request, context) {
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const project = await readProject(id);
    if (project.stages.capture.status === "running") {
      try {
        const extracted = join(projectDirectory(id), "capture", "extracted");
        const text = await readFile(join(extracted, "visible-text.txt"), "utf8");
        const metadata = JSON.parse(await readFile(join(extracted, "site-content.json"), "utf8"));
        if (text.trim() && metadata.pagesVisited > 0) {
          project.status = "needs_review";
          project.activeStage = "source_review";
          project.stages.capture = stageState("complete", `Website content captured from ${metadata.pagesVisited} pages.`, { path: `${id}/capture` });
          project.stages.source_review = stageState("needs_review", "Review captured page text and media before drafting a storyboard.");
          await saveProject(project);
        }
      } catch { /* The capture worker has not produced complete review artifacts yet. */ }
    }
    return NextResponse.json({ project }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Project not found." }, { status: 404 });
  }
}

export async function PATCH(request, context) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const project = await readProject(id);
    const body = await request.json();
    if (typeof body.name === "string") project.name = body.name.trim().slice(0, 80) || project.name;
    if (typeof body.prompt === "string") project.brief.prompt = body.prompt.trim().slice(0, 5000);
    if (typeof body.audience === "string") project.brief.audience = body.audience.trim().slice(0, 180);
    if (typeof body.tone === "string") project.brief.tone = body.tone.trim().slice(0, 80);
    await saveProject(project);
    return NextResponse.json({ project });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not update project." }, { status: 400 });
  }
}
