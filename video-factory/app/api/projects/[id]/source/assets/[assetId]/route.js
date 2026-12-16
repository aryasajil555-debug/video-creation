import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { NextResponse } from "next/server";
import { isProjectId, projectDirectory } from "../../../../../../../lib/projects.mjs";

export const runtime = "nodejs";
const MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);
const ASSET_ID = /^img-[a-f0-9]{16}$/;

export async function GET(_request, context) {
  const { id, assetId } = await context.params;
  if (!isProjectId(id) || !ASSET_ID.test(assetId)) return NextResponse.json({ error: "Image not found." }, { status: 404 });
  try {
    const directory = projectDirectory(id);
    const metadata = JSON.parse(await readFile(join(directory, "capture", "extracted", "site-content.json"), "utf8"));
    const asset = (metadata.assets || []).find((entry) => entry.assetId === assetId);
    if (!asset?.localPath || !MIME_TYPES.has(asset.mimeType) || !/^capture\/assets\/images\/img-[a-f0-9]{16}\.(?:jpg|png|webp|avif)$/.test(asset.localPath)) {
      return NextResponse.json({ error: "Image not found." }, { status: 404 });
    }
    const captureRoot = await realpath(join(directory, "capture", "assets", "images"));
    const file = await realpath(resolve(directory, asset.localPath));
    if (!file.startsWith(`${captureRoot}${sep}`)) return NextResponse.json({ error: "Invalid image path." }, { status: 400 });
    const info = await stat(file);
    if (!info.isFile() || info.size > 5 * 1024 * 1024) return NextResponse.json({ error: "Image is unavailable." }, { status: 404 });
    const bytes = await readFile(file);
    return new Response(bytes, { headers: {
      "Content-Type": asset.mimeType,
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `inline; filename="${assetId}"`,
    } });
  } catch {
    return NextResponse.json({ error: "Image not found." }, { status: 404 });
  }
}
