import { NextResponse } from "next/server";
import { isProjectId, projectDirectory, readProject } from "../../../../../../lib/projects.mjs";
import { getFailedNarrationDetails, getSuggestedWordLimit, suggestShorterNarration } from "../../../../../../lib/narration-suggestion.mjs";
import { isSameOrigin } from "../../../../../../lib/security.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const runtime = "nodejs";

export async function POST(request, context) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
  const { id } = await context.params;
  if (!isProjectId(id)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  try {
    const body = await request.json();
    const project = await readProject(id);
    const storyboard = JSON.parse(await readFile(join(projectDirectory(id), "storyboard.json"), "utf8"));
    if (Number(body.revision) !== project.storyboardRevision || storyboard.revision !== project.storyboardRevision) {
      return NextResponse.json({ error: "This storyboard changed. Reload it before requesting a suggestion." }, { status: 409 });
    }
    const failed = getFailedNarrationDetails(project, storyboard);
    if (!failed || body.sceneId !== failed.scene.id) {
      return NextResponse.json({ error: "A narration issue for this scene is not awaiting review." }, { status: 409 });
    }
    const baseUrl = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
    const configuredTimeout = Number(process.env.OLLAMA_TIMEOUT_MS || 120000);
    const timeoutMs = Number.isFinite(configuredTimeout) ? Math.min(Math.max(configuredTimeout, 1000), 60000) : 60000;
    const maxWords = getSuggestedWordLimit(failed.scene.narration, failed.scene.durationSeconds, failed.speechDurationSeconds);
    if (!maxWords) return NextResponse.json({ error: "This narration cannot be shortened automatically. Edit it directly in the scene." }, { status: 422 });
    const suggestion = await suggestShorterNarration({
      narration: failed.scene.narration,
      sceneDurationSeconds: failed.scene.durationSeconds,
      maxWords,
      baseUrl,
      model: process.env.OLLAMA_MODEL || "qwen3.5:9b",
      timeoutMs,
    });
    return NextResponse.json({ suggestion, sceneId: failed.scene.id, maxWords, revision: storyboard.revision }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Could not prepare a narration suggestion." }, { status: 502 });
  }
}
