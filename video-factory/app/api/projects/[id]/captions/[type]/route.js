import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory } from "../../../../../../lib/projects.mjs";

export const runtime = "nodejs";

export async function GET(_request, context) {
  const { id, type } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  if (!new Set(["srt", "vtt"]).has(type)) return NextResponse.json({ error: "Caption format not found." }, { status: 404 });
  try {
    const content = await readFile(join(projectDirectory(id), "audio", `captions.${type}`));
    return new Response(content, { headers: {
      "Content-Type": type === "srt" ? "application/x-subrip; charset=utf-8" : "text/vtt; charset=utf-8",
      "Content-Disposition": `attachment; filename="${id}-captions.${type}"`,
      "X-Content-Type-Options": "nosniff",
    } });
  } catch {
    return NextResponse.json({ error: "Captions are not ready yet." }, { status: 404 });
  }
}
