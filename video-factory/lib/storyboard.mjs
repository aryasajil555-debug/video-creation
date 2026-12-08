const fieldNames = ["Duration", "Visual Direction", "On-Screen Copy", "Narration"];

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
    };
    cursor += durationSeconds;
    return normalized;
  });
  return validateStoryboard({ scenes, totalDurationSeconds: cursor }, options);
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
  const scenes = storyboard.scenes.map((scene, index) => [
    `### Scene ${index + 1}: ${scene.title}`,
    `- **Duration:** ${scene.durationSeconds} sec`,
    `- **Visual Direction:** ${scene.visual}`,
    `- **On-Screen Copy:** ${scene.onScreen}`,
    `- **Narration:** ${scene.narration}`,
  ].join("\n")).join("\n\n");
  return `# Storyboard draft — approval required\n\n> Status: DRAFT. Do not build or render until the user explicitly approves this storyboard.\n\n${scenes}\n`;
}
