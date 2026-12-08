import { NextResponse } from "next/server";
import { createProject, listProjects, validateProjectInput } from "../../../lib/projects.mjs";
import { isSameOrigin } from "../../../lib/security.mjs";

export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json({ projects: await listProjects() }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
  try {
    const input = validateProjectInput(await request.json());
    const project = await createProject(input);
    return NextResponse.json({ project }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not create project." }, { status: 400 });
  }
}
