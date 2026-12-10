import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { join, resolve, sep } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory, readProject } from "../../../../../../lib/projects.mjs";

export const runtime = "nodejs";

export async function GET(_request, context) {
  const { id, format } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  if (!["landscape", "portrait", "square"].includes(format)) return NextResponse.json({ error: "Video format not found." }, { status: 404 });
  try {
    const project = await readProject(id);
    const output = project.outputs?.find((item) => item.format === format);
    if (!output?.path) return NextResponse.json({ error: "This format has not been rendered." }, { status: 404 });
    const root = projectDirectory(id);
    const file = resolve(root, output.path);
    if (!file.startsWith(`${root}${sep}`)) return NextResponse.json({ error: "Invalid output path." }, { status: 400 });
    const info = await stat(file);
    const range = _request.headers.get("range");
    const match = range?.match(/^bytes=(\d*)-(\d*)$/);
    let start = 0;
    let end = info.size - 1;
    let status = 200;
    if (match) {
      start = match[1] ? Number(match[1]) : 0;
      end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
      if (start > end || start >= info.size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${info.size}` } });
      status = 206;
    }
    const stream = createReadStream(file, { start, end });
    const headers = {
      "Content-Type": "video/mp4",
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      "Content-Disposition": `inline; filename="${id}-${format}.mp4"`,
      "X-Content-Type-Options": "nosniff",
    };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${info.size}`;
    return new Response(Readable.toWeb(stream), { status, headers });
  } catch {
    return NextResponse.json({ error: "The video output is not available." }, { status: 404 });
  }
}
