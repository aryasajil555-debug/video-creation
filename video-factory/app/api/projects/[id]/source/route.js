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
    let metadata = null;
    try { metadata = JSON.parse(await readFile(join(projectDirectory(id), "capture", "extracted", "site-content.json"), "utf8")); } catch { /* Older capture artifact. */ }
    let diagnostics = [];
    try { diagnostics = (await readFile(join(projectDirectory(id), "capture", "extracted", "capture-log.jsonl"), "utf8")).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).slice(-60); } catch { /* Older capture artifact. */ }
    const assets = (metadata?.assets || []).filter((asset) => asset.assetId && asset.localPath && /^img-[a-f0-9]{16}$/.test(asset.assetId)).map((asset) => ({
      assetId: asset.assetId,
      alt: asset.alt || asset.pageTitle || "Website image",
      description: asset.description || "",
      sectionContext: asset.sectionContext || "",
      source: asset.source || "rendered-image",
      sourceUrl: asset.url,
      pageUrl: asset.pageUrl,
      pageTitle: asset.pageTitle,
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      relevance: asset.relevance,
      previewUrl: `/api/projects/${id}/source/assets/${asset.assetId}`,
    }));
    const eligible = new Set(assets.map((asset) => asset.assetId));
    const selectedAssetIds = Array.isArray(project.selectedAssetIds)
      ? project.selectedAssetIds.filter((assetId) => eligible.has(assetId))
      : [];
    return NextResponse.json({ text, truncated: text.length === 40_000, sourceUrl: project.brief.url, pagesVisited: metadata?.pagesVisited || 0, pages: (metadata?.pages || []).map((page) => ({ url: page.url, title: page.title, relevance: page.relevance, headings: (page.headings || []).slice(0, 12), facts: (page.facts || []).map((fact) => ({ evidenceId: fact.evidenceId, kind: fact.kind, text: fact.text, sourceUrl: fact.sourceUrl })) })), assets, selectedAssetIds, diagnostics }, { headers: { "Cache-Control": "no-store" } });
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
    if (body.selectedAssetIds !== undefined) {
      if (!Array.isArray(body.selectedAssetIds) || body.selectedAssetIds.length > 12 || body.selectedAssetIds.some((assetId) => typeof assetId !== "string" || !/^img-[a-f0-9]{16}$/.test(assetId))) {
        return NextResponse.json({ error: "Choose up to 12 valid captured image assets." }, { status: 400 });
      }
      const metadata = JSON.parse(await readFile(join(projectDirectory(id), "capture", "extracted", "site-content.json"), "utf8"));
      const available = new Set((metadata.assets || []).map((asset) => asset.assetId));
      if (body.selectedAssetIds.some((assetId) => !available.has(assetId))) return NextResponse.json({ error: "One or more selected assets are no longer available." }, { status: 409 });
      project.selectedAssetIds = [...new Set(body.selectedAssetIds)];
    }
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
