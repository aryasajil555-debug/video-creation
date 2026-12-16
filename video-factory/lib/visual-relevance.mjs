const STOP_WORDS = new Set("a an and are as at be by for from has have in into is it its of on or that the their this to was were what when where which who with about your video make create tell explain introduce promote company product service user customer scene show using use real world the this their through across during".split(" "));

function terms(value) {
  return [...new Set(String(value || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])]
    .filter((term) => term.length > 2 && !STOP_WORDS.has(term));
}

export function rankSceneAssets(scene, assets, evidencePages = []) {
  const sceneTerms = new Set(terms([scene.title, scene.onScreen, scene.visual, scene.narration].join(" ")));
  const evidenceIds = new Set(scene.evidenceIds || []);
  const citedPages = evidencePages.filter((page) => page.facts?.some((fact) => evidenceIds.has(fact.evidenceId)));
  const evidenceText = citedPages.flatMap((page) => [page.pageTitle, ...(page.facts || []).filter((fact) => evidenceIds.has(fact.evidenceId)).map((fact) => fact.text)]).join(" ");
  const evidenceTerms = new Set(terms(evidenceText));

  return (assets || []).map((asset) => {
    if (["open-graph", "social-metadata"].includes(asset.source) && !asset.alt && !asset.description) return null;
    const assetTerms = new Set(terms([asset.alt, asset.description, asset.sectionContext, asset.pageTitle, asset.url].join(" ")));
    let score = 0;
    for (const term of sceneTerms) if (assetTerms.has(term)) score += 3;
    for (const term of evidenceTerms) if (assetTerms.has(term)) score += 2;
    if (citedPages.some((page) => (page.pageUrl || page.url) === asset.pageUrl)) score += 8;
    return { asset, score };
  }).filter((candidate) => candidate && candidate.asset.assetId && candidate.score >= 5)
    .sort((left, right) => right.score - left.score || String(left.asset.assetId).localeCompare(String(right.asset.assetId)));
}

export function selectSceneAssets(scenes, assets, evidencePages = []) {
  const selected = [];
  const usedAssetIds = new Set();
  for (const scene of scenes || []) {
    const requestedIds = new Set(scene.assetIds || []);
    const legacyOrExplicitSource = !scene.visualMode || scene.visualMode === "source-image";
    const candidates = (assets || []).filter((asset) => requestedIds.has(asset.assetId) || legacyOrExplicitSource && !requestedIds.size);
    const ranked = rankSceneAssets(scene, candidates, evidencePages);
    const match = ranked.find(({ asset }) => !usedAssetIds.has(asset.assetId)) || ranked[0];
    const assetIds = match ? [match.asset.assetId] : [];
    if (match) usedAssetIds.add(match.asset.assetId);
    const requestedMode = scene.visualMode || "source-image";
    const visualMode = requestedMode === "source-image" && !assetIds.length || requestedMode === "inspired-graphic"
      ? "generated-video" : requestedMode;
    selected.push({ ...scene, assetIds, visualMode });
  }
  return selected;
}

function labeledVisualSections(visual) {
  const labels = {
    subject: "main visual subject",
    appearance: "subject appearance",
    action: "physical action",
    environment: "environment",
    background: "background and environment",
    angle: "camera angle",
    camera: "camera movement",
    movement: "human or object movement",
    lighting: "lighting and visual style",
    style: "visual style",
    progression: "motion progression",
  };
  const source = String(visual || "");
  const sections = {};
  const pattern = /(?:^|[;\.\n])\s*(subject|main visual subject|subject appearance|appearance|physical action|action|environment|background(?: and environment)?|camera angle|camera(?: movement)?|movement|human or object movement|motion progression|lighting(?:\/style| and visual style)?|visual style|style)\s*:\s*/ig;
  const matches = [...source.matchAll(pattern)];
  for (const [index, match] of matches.entries()) {
    const start = (match.index || 0) + match[0].length;
    const end = matches[index + 1]?.index ?? source.length;
    const name = match[1].toLowerCase();
    const key = name === "subject" || name === "main visual subject" ? "subject"
      : name.includes("appearance") ? "appearance"
        : name.includes("action") ? "action"
          : name === "environment" ? "environment"
            : name.startsWith("background") ? "background"
              : name === "camera angle" ? "angle"
                : name.startsWith("camera") ? "camera"
                    : name.includes("progression") ? "progression"
                      : name.includes("movement") ? "movement"
                    : name === "visual style" || name === "style" ? "style" : "lighting";
    sections[key] = source.slice(start, end).trim().replace(/[;\s]+$/, "");
  }
  return { sections, labels };
}

function buildScenePrompt(scene, { evidencePages = [], referenceAsset = null, generatedKeyframe = false, retry = false, generationMode = "video" } = {}) {
  const { sections, labels } = labeledVisualSections(scene.visual);
  const evidenceIds = new Set(scene.evidenceIds || []);
  const sourceEvidence = evidencePages.flatMap((page) => (page.facts || [])
    .filter((fact) => evidenceIds.has(fact.evidenceId))
    .map((fact) => `${page.pageTitle || "Website"}: ${fact.text}`))
    .slice(0, 1);
  const evidence = (referenceAsset ? "" : sourceEvidence.join(" | ")).replace(/\s+/g, " ").slice(0, 100);
  const bounded = (value, limit) => String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const subject = bounded(sections.subject || scene.title || "The subject described in the approved storyboard", 100);
  const action = bounded(sections.action || `Show ${subject} performing the approved scene activity.`, 105);
  const fields = [
    [labels.subject, subject, 100],
    [labels.appearance, sections.appearance || "Natural, believable appearance appropriate to the reviewed business context", 82],
    [labels.action, action, 105],
    [labels.environment, sections.environment || evidence && `A real-world work setting relevant to ${subject}`, 72],
    [labels.background, sections.background || "Plausible real environment with depth and useful context", 72],
    ["camera angle", sections.angle || "Eye-level medium shot", 48],
    [labels.camera, sections.camera || "Slow, steady tracking move that keeps the subject clear", 76],
    [labels.lighting, sections.lighting || "Soft practical daylight with realistic tones", 56],
    ["visual style", sections.style || "Photorealistic documentary-commercial footage", 64],
    [labels.movement, sections.movement || `A continuous, physically plausible progression: ${action}`, 92],
    [labels.progression, sections.progression || sections.movement || `A continuous action that develops naturally: ${action}`, 92],
  ];
  const lines = [
    generationMode === "image"
      ? "Create one original photorealistic live-action keyframe, a single coherent moment (not a collage); no added text, logos, or UI."
      : "Photorealistic live-action, one continuous shot; no cuts, added titles, captions, logos, or overlays.",
    ...fields.map(([label, value, limit]) => `${label}: ${bounded(value, limit)}`),
    evidence ? `Reviewed source context: ${evidence}` : "Use only approved scene details; invent no product claims, logos, or displayed data.",
    referenceAsset ? `Use the approved image as exact visual anchor; preserve its layout and visible text/data unchanged; add no controls or UI. Ref: ${bounded(referenceAsset.alt || referenceAsset.description || referenceAsset.pageTitle || "approved website image", 74)}.` : "Derive the scene from the reviewed business information; do not imitate a specific person's identity.",
    generatedKeyframe ? "Animate the provided generated keyframe into a real continuous moving shot; preserve the same subject, appearance, environment, palette, and composition while adding the described natural action and camera movement." : "",
    retry ? "Correction: keep the named subject recognizable and visibly performing the requested action throughout." : "",
    "Exclude abstract geometry, glowing particles, unrelated futuristic imagery, and decorative shapes.",
  ].filter(Boolean);
  const limit = generationMode === "image" ? 1800 : 1200;
  let prompt = lines.join("\n");
  if (prompt.length > limit) {
    for (let index = fields.length - 1; index >= 1 && prompt.length > limit; index -= 1) {
      const [label, value, fieldLimit] = fields[index];
      const overflow = prompt.length - limit;
      const shortened = bounded(value, Math.max(24, fieldLimit - overflow - 4));
      fields[index][1] = shortened;
      lines[index + 1] = `${label}: ${shortened}`;
      prompt = lines.join("\n");
    }
  }
  return prompt.slice(0, limit);
}

export function buildSceneVideoPrompt(scene, options = {}) {
  return buildScenePrompt(scene, { ...options, generationMode: "video" });
}

export function buildSceneImagePrompt(scene, options = {}) {
  return buildScenePrompt(scene, { ...options, generationMode: "image" });
}

export function passesVisualQualityGate(clip) {
  return clip?.visualRelevance?.status === "evaluated"
    && clip.visualRelevance.relevant === true
    && Number.isFinite(clip.visualRelevance.score)
    && clip.visualRelevance.score >= 0.65
    && clip.visualRelevance.motionCheck?.status === "passed"
    && clip.visualRelevance.motionCheck.present === true;
}

export async function evaluateVisualRelevance({ scene, prompt, frames, baseUrl, model, timeoutMs = 120_000, fetchImpl = fetch }) {
  if (!Array.isArray(frames) || frames.length === 0) return { status: "unavailable", reason: "No representative frames were extracted for visual review." };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const results = [];
    for (const [index, frame] of frames.entries()) {
      const response = await fetchImpl(`${String(baseUrl).replace(/\/$/, "")}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          stream: false,
          think: false,
          options: { temperature: 0, num_predict: 256 },
          format: {
            type: "object",
            additionalProperties: false,
            required: ["relevant", "score", "observedSubject", "reason"],
            properties: {
              relevant: { type: "boolean" },
              score: { type: "number", minimum: 0, maximum: 1 },
              observedSubject: { type: "string" },
              reason: { type: "string" },
            },
          },
          messages: [{
            role: "user",
            content: `Assess only this single representative frame (${index + 1} of ${frames.length}) from a generated video. Compare visible content with the approved scene and exact video prompt. A black/blank frame, unreadable/vanished product screen, unrelated image, or abstract geometry is not relevant, even if another frame might match. Judge the subject and action; return relevant=true only when this frame itself clearly shows the requested subject. Scene title: ${scene.title}. Requested visual direction: ${scene.visual}. Exact video prompt: ${prompt}`,
            images: [frame],
          }],
        }),
      });
      if (!response.ok) return { status: "unavailable", reason: `Vision model returned HTTP ${response.status} for frame ${index + 1}: ${(await response.text().catch(() => "")).slice(0, 300)}` };
      const body = await response.json();
      const parsed = JSON.parse(body.message?.content || "{}");
      if (typeof parsed.relevant !== "boolean" || !Number.isFinite(parsed.score)) {
        return { status: "unavailable", reason: `Vision model returned an invalid relevance assessment for frame ${index + 1}.` };
      }
      results.push({ ...parsed, score: Math.max(0, Math.min(1, parsed.score)), relevant: parsed.relevant && parsed.score >= 0.65 });
    }
    const relevantCount = results.filter((result) => result.relevant).length;
    const score = results.reduce((sum, result) => sum + result.score, 0) / results.length;
    const relevant = results.length > 0 && relevantCount === results.length;
    const reason = results.map((result, index) => `Frame ${index + 1}: ${result.relevant ? "match" : "mismatch"} (${result.score.toFixed(2)}) — ${result.reason}`).join(" ");
    return {
      status: "evaluated",
      relevant,
      score: Number(score.toFixed(3)),
      observedSubject: [...new Set(results.map((result) => result.observedSubject).filter(Boolean))].join("; ").slice(0, 500),
      reason: `${relevantCount}/${results.length} sampled frames matched; ${reason}`.slice(0, 1600),
      frameChecks: results.map(({ relevant: frameRelevant, score: frameScore, observedSubject }) => ({ relevant: frameRelevant, score: frameScore, observedSubject })),
    };
  } catch (error) {
    return { status: "unavailable", reason: error.name === "AbortError" ? "Vision relevance review timed out." : error.message };
  } finally {
    clearTimeout(timer);
  }
}
