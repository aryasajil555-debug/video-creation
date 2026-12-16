const fieldNames = ["Duration", "Visual Direction", "On-Screen Copy", "Narration"];
export const visualModes = ["source-image", "inspired-graphic", "kinetic-type", "data-visualization", "generated-video"];
export const visualMotions = ["ken-burns-in", "ken-burns-out", "pan-left", "pan-right", "parallax", "draw-on", "kinetic-type", "orbit"];
export const visualLayouts = ["full-bleed", "split-left", "split-right", "editorial", "centered"];
export const visualTransitions = ["cut", "push-left", "push-right", "zoom", "mask-reveal"];
export const visualGraphicTypes = ["network", "timeline", "workflow", "radial", "bars", "orbit"];

function cleanText(value) {
  return String(value ?? "")
    .replace(/(?:^|\n|\s)\s*(?:#{1,6}\s*)?(?:\*{0,2}\s*)?Factuality Checklist\b[\s\S]*$/i, "")
    .replace(/\*{1,2}/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function fieldKey(line) {
  const match = line.match(/^\s*(?:[-*+]\s*)?\*{0,2}\s*(Duration|Visual Direction|On-Screen Copy|Narration)\s*:\s*\*{0,2}\s*(.*)$/i);
  return match ? { key: fieldNames.find((name) => name.toLowerCase() === match[1].toLowerCase()), value: match[2] } : null;
}

export function parseStoryboard(markdown, options = {}) {
  const text = String(markdown ?? "")
    .replace(/^\s*```(?:markdown|md|text)?\s*/i, "")
    .replace(/\s*```\s*$/i, "");
  const blocks = text.split(/(?=^\s*#{2,3}\s*Scene\s+\d+\s*[:—-])/im)
    .filter((block) => /^\s*#{2,3}\s*Scene\s+\d+\s*[:—-]/im.test(block));
  if (!blocks.length) throw new Error("No scene headings found. Expected '### Scene 1: Title'.");

  let cursor = 0;
  const scenes = blocks.map((block, index) => {
    const titleMatch = block.match(/^\s*#{2,3}\s*Scene\s+\d+\s*[:—-]\s*(.+)$/im);
    const title = cleanText(titleMatch?.[1]);
    const fields = new Map();
    let activeField = null;
    for (const line of block.split(/\r?\n/)) {
      const next = fieldKey(line);
      if (next) {
        activeField = next.key;
        fields.set(activeField, [next.value]);
      } else if (activeField && !/^\s*(?:#{1,6}\s+|(?:[-*+]\s*)?\*{0,2}\s*(?:Factuality Checklist|Notes?|Status)\s*\*{0,2}\s*:)/i.test(line)) {
        const value = line.trim().replace(/^(?:[-*+]\s*)/, "");
        if (value) fields.get(activeField).push(value);
        else activeField = null;
      } else if (activeField) {
        activeField = null;
      }
    }
    const durationText = cleanText(fields.get("Duration")?.join(" ") ?? "");
    const durationSeconds = Number(durationText.match(/\d+(?:\.\d+)?/)?.[0] ?? 0);
    const scene = {
      id: `scene-${String(index + 1).padStart(2, "0")}`,
      title: title || `Scene ${index + 1}`,
      startSeconds: cursor,
      durationSeconds,
      onScreen: cleanText(fields.get("On-Screen Copy")?.join(" ")),
      visual: cleanText(fields.get("Visual Direction")?.join(" ")),
      narration: cleanText(fields.get("Narration")?.join(" ")),
    };
    cursor += durationSeconds;
    return scene;
  });
  return validateStoryboard({ scenes, totalDurationSeconds: cursor }, options).scenes;
}

export function normalizeStructuredStoryboard(value, options = {}) {
  let parsed = value;
  if (typeof value === "string") {
    const unfenced = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    try { parsed = JSON.parse(unfenced); }
    catch (error) { throw new Error(`Ollama returned invalid JSON: ${error.message}`); }
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.scenes)) {
    throw new Error("Structured storyboard must have a 'scenes' array.");
  }
  let cursor = 0;
  const scenes = parsed.scenes.map((scene, index) => {
    const durationSeconds = Number(scene.durationSeconds);
    const normalized = {
      id: `scene-${String(index + 1).padStart(2, "0")}`,
      title: cleanText(scene.title) || `Scene ${index + 1}`,
      startSeconds: cursor,
      durationSeconds,
      onScreen: cleanText(scene.onScreen),
      visual: cleanText(scene.visual),
      narration: cleanText(scene.narration),
      visualMode: visualModes.includes(scene.visualMode) ? scene.visualMode : "inspired-graphic",
      generationStrategy: ["auto", "keyframe-to-video", "text-to-video"].includes(scene.generationStrategy) ? scene.generationStrategy : "auto",
      assetIds: Array.isArray(scene.assetIds) ? [...new Set(scene.assetIds.filter((assetId) => typeof assetId === "string" && /^img-[a-f0-9]{16}$/.test(assetId)))].slice(0, 2) : [],
      motionPreset: visualMotions.includes(scene.motionPreset) ? scene.motionPreset : ["ken-burns-in", "pan-left", "draw-on", "kinetic-type"][index % 4],
      layoutPreset: visualLayouts.includes(scene.layoutPreset) ? scene.layoutPreset : ["full-bleed", "split-right", "split-left", "editorial", "centered"][index % 5],
      transition: visualTransitions.includes(scene.transition) ? scene.transition : ["mask-reveal", "push-left", "zoom", "push-right", "cut"][index % 5],
      graphicType: visualGraphicTypes.includes(scene.graphicType) ? scene.graphicType : ["orbit", "network", "timeline", "workflow", "radial"][index % 5],
      evidenceIds: Array.isArray(scene.evidenceIds) ? [...new Set(scene.evidenceIds.filter((evidenceId) => typeof evidenceId === "string" && /^fact-[a-f0-9]{14}$/.test(evidenceId)))].slice(0, 6) : [],
    };
    cursor += durationSeconds;
    return normalized;
  });
  const rawStrategy = parsed.creativeStrategy && typeof parsed.creativeStrategy === "object" ? parsed.creativeStrategy : null;
  const creativeStrategy = rawStrategy ? {
    companySummary: cleanText(rawStrategy.companySummary).slice(0, 500),
    offerings: Array.isArray(rawStrategy.offerings) ? rawStrategy.offerings.filter((item) => typeof item === "string").slice(0, 8).map((item) => cleanText(item).slice(0, 220)) : [],
    problemsSolved: Array.isArray(rawStrategy.problemsSolved) ? rawStrategy.problemsSolved.filter((item) => typeof item === "string").slice(0, 8).map((item) => cleanText(item).slice(0, 220)) : [],
    targetAudience: cleanText(rawStrategy.targetAudience).slice(0, 240) || "Not specified",
    valueProposition: cleanText(rawStrategy.valueProposition).slice(0, 300),
    mainMessage: cleanText(rawStrategy.mainMessage).slice(0, 300),
    selectedTopics: Array.isArray(rawStrategy.selectedTopics) ? rawStrategy.selectedTopics.filter((item) => typeof item === "string").slice(0, 6).map((item) => cleanText(item).slice(0, 180)) : [],
    storyline: cleanText(rawStrategy.storyline).slice(0, 500),
    callToAction: cleanText(rawStrategy.callToAction).slice(0, 220),
    evidenceIds: Array.isArray(rawStrategy.evidenceIds) ? [...new Set(rawStrategy.evidenceIds.filter((id) => typeof id === "string" && /^fact-[a-f0-9]{14}$/.test(id)))].slice(0, 16) : [],
  } : null;
  return validateStoryboard({ scenes, totalDurationSeconds: cursor, ...(creativeStrategy ? { creativeStrategy } : {}) }, options);
}

function validateStoryboard(storyboard, { targetDurationSeconds } = {}) {
  if (!storyboard.scenes.length) throw new Error("No scenes were returned.");
  const invalid = storyboard.scenes.find((scene) => !scene.title || !Number.isFinite(scene.durationSeconds) || scene.durationSeconds <= 0 || !scene.onScreen || !scene.visual || !scene.narration);
  if (invalid) {
    const missing = [!invalid.title && "title", !(invalid.durationSeconds > 0) && "positive duration", !invalid.onScreen && "on-screen copy", !invalid.visual && "visual direction", !invalid.narration && "narration"].filter(Boolean).join(", ");
    throw new Error(`${invalid.id} is missing ${missing}.`);
  }
  if (targetDurationSeconds && Math.abs(storyboard.totalDurationSeconds - targetDurationSeconds) > 0.01) {
    throw new Error(`Scene durations total ${storyboard.totalDurationSeconds}s; the brief requests ${targetDurationSeconds}s.`);
  }
  return storyboard;
}

export function renderStoryboardMarkdown(storyboard) {
  const strategy = storyboard.creativeStrategy;
  const summary = strategy ? [
    "## Evidence-grounded creative strategy",
    `- **Company:** ${strategy.companySummary || "Not specified"}`,
    `- **Offerings:** ${(strategy.offerings || []).join("; ") || "Not specified"}`,
    `- **Problems addressed:** ${(strategy.problemsSolved || []).join("; ") || "Not specified"}`,
    `- **Target audience:** ${strategy.targetAudience || "Not specified"}`,
    `- **Value proposition:** ${strategy.valueProposition || "Not specified"}`,
    `- **Main message:** ${strategy.mainMessage || "Not specified"}`,
    `- **Selected topics:** ${(strategy.selectedTopics || []).join("; ") || "Not specified"}`,
    `- **Storyline:** ${strategy.storyline || "Not specified"}`,
    `- **Call to action:** ${strategy.callToAction || "Not specified"}`,
  ].join("\n") : "";
  const scenes = storyboard.scenes.map((scene, index) => [
    `### Scene ${index + 1}: ${scene.title}`,
    `- **Duration:** ${scene.durationSeconds} sec`,
    `- **Visual Direction:** ${scene.visual}`,
    `- **On-Screen Copy:** ${scene.onScreen}`,
    `- **Narration:** ${scene.narration}`,
  ].join("\n")).join("\n\n");
  return `# Storyboard draft — approval required\n\n> Status: DRAFT. Do not build or render until the user explicitly approves this storyboard.\n\n${summary ? `${summary}\n\n` : ""}${scenes}\n`;
}
