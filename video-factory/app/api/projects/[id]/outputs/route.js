import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory } from "../../../../../lib/projects.mjs";

export const runtime = "nodejs";

export async function GET(_request, context) {
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const outputs = JSON.parse(await readFile(join(projectDirectory(id), "outputs.json"), "utf8"));
    return NextResponse.json(outputs, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "No rendered outputs are available yet." }, { status: 404 });
  }
}
