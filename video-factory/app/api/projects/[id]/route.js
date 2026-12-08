import { NextResponse } from "next/server";
import { isProjectId, readProject, saveProject } from "../../../../lib/projects.mjs";
import { isSameOrigin } from "../../../../lib/security.mjs";

export const runtime = "nodejs";

export async function GET(_request, context) {
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    return NextResponse.json({ project: await readProject(id) }, { headers: { "Cache-Control": "no-store" } });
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
