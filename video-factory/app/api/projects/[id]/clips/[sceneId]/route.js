import { createReadStream } from "node:fs";
import { realpath, readFile, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { join, resolve, sep } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory, readProject } from "../../../../../../lib/projects.mjs";

export const runtime = "nodejs";

export async function GET(request, context) {
  const { id, sceneId } = await context.params;
  if (!isProjectId(id) || !/^scene-\d{2}$/.test(sceneId || "")) return NextResponse.json({ error: "Generated clip not found." }, { status: 404 });
  try {
    const project = await readProject(id);
    const directory = projectDirectory(id);
    const manifest = JSON.parse(await readFile(join(directory, "assets", "generated", "manifest.json"), "utf8"));
    if (manifest.revision !== project.storyboardRevision) return NextResponse.json({ error: "This generated clip is stale." }, { status: 404 });
    const clip = manifest.clips?.find((item) => item.sceneId === sceneId && item.revision === manifest.revision);
    if (!clip || !/^assets\/generated\/scene-\d{2}-r\d+-[a-f0-9]{8}\.mp4$/.test(clip.path || "")) return NextResponse.json({ error: "Generated clip not found." }, { status: 404 });
    const root = await realpath(join(directory, "assets", "generated"));
    const file = await realpath(resolve(directory, clip.path));
    if (!file.startsWith(`${root}${sep}`)) return NextResponse.json({ error: "Invalid generated clip path." }, { status: 400 });
    const info = await stat(file);
    if (!info.isFile() || info.size > 200 * 1024 * 1024) return NextResponse.json({ error: "Generated clip is unavailable." }, { status: 404 });
    const range = request.headers.get("range");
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
    const headers = {
      "Content-Type": "video/mp4",
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      "Content-Disposition": `inline; filename="${sceneId}.mp4"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${info.size}`;
    return new Response(Readable.toWeb(createReadStream(file, { start, end })), { status, headers });
  } catch {
    return NextResponse.json({ error: "Generated clip is not available for this project." }, { status: 404 });
  }
}
