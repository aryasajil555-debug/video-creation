import { NextResponse } from "next/server";
import { isProjectId } from "../../../../../lib/projects.mjs";
import { startProjectJob } from "../../../../../lib/start-job.mjs";
import { isSameOrigin } from "../../../../../lib/security.mjs";

export const runtime = "nodejs";

export async function POST(request, context) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const result = await startProjectJob(id, "pipeline");
    return NextResponse.json({ ok: true, ...result }, { status: 202 });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not continue the approved pipeline." }, { status: error.status || 400 });
  }
}
