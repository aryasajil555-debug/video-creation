const sceneList = document.querySelector("#scene-list");
const factsList = document.querySelector("#facts-list");
const caveatsList = document.querySelector("#caveats-list");
const statusChip = document.querySelector("#status-chip");
const approvalCheck = document.querySelector("#approve-check");
const generateButton = document.querySelector("#generate-button");
const renderStatus = document.querySelector("#render-status");
const saveStoryboardButton = document.querySelector("#save-storyboard");
const saveState = document.querySelector("#save-state");
let storyboardDirty = false;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function appendBulletList(target, values) {
  for (const value of values ?? []) target.append(el("li", "", value));
}

function renderScenes(scenes) {
  sceneList.replaceChildren();
  for (const [index, scene] of scenes.entries()) {
    const card = el("article", "scene-card");
    const marker = el("div", "scene-marker");
    marker.append(el("span", "scene-index", `SCENE ${String(index + 1).padStart(2, "0")}`));
    marker.append(el("span", "scene-time", scene.time));
    marker.append(el("span", "scene-duration", "TIMECODE"));

    const copy = el("div", "scene-copy");
    copy.append(el("span", "scene-tag", scene.scene.toUpperCase()));
    copy.append(el("h3", "", scene.scene));
    const headlineLabel = el("label", "scene-headline-label", "ON-SCREEN HEADLINE · EDITABLE");
    headlineLabel.htmlFor = `headline-${index + 1}`;
    const headline = el("textarea", "headline-editor");
    headline.id = `headline-${index + 1}`;
    headline.maxLength = 80;
    headline.value = scene.onScreen ?? "";
    headline.dataset.sceneIndex = String(index);
    headline.addEventListener("input", () => {
      storyboardDirty = true;
      approvalCheck.checked = false;
      approvalCheck.disabled = true;
      generateButton.disabled = true;
      saveStoryboardButton.disabled = false;
      saveState.textContent = "Unsaved changes · save before approval";
      statusChip.textContent = "UNSAVED CHANGES";
    });
    copy.append(headlineLabel, headline);

    const details = el("div", "scene-details");
    const visualLabel = el("span", "detail-label", "VISUAL DIRECTION");
    const visualText = el("p", "detail-text", scene.visual);
    const narrationLabel = el("span", "detail-label", "NARRATION DRAFT");
    const narration = el("p", "narration", scene.narration);
    details.append(visualLabel, visualText, narrationLabel, narration);
    card.append(marker, copy, details);
    sceneList.append(card);
  }
  if (!scenes?.length) sceneList.append(el("div", "empty-card", "No storyboard scenes were found. Check the saved storyboard file."));
}

function setState(project) {
  if (project.state?.status === "rendering") {
    statusChip.textContent = "RENDERING";
    statusChip.className = "draft-chip active-chip";
    generateButton.disabled = true;
    generateButton.querySelector("span").textContent = "Rendering video…";
    approvalCheck.disabled = true;
    renderStatusPanel(project.state);
    return;
  }
  if (project.state?.status === "rendered" && project.state.pipelineVersion >= project.pipelineVersion && project.state.output === "renders/aibqs-explainer-final.mp4") {
    statusChip.textContent = "MP4 READY";
    statusChip.className = "draft-chip ready-chip";
    approvalCheck.checked = true;
    approvalCheck.disabled = false;
    generateButton.disabled = false;
    generateButton.querySelector("span").textContent = "Regenerate improved versions";
    renderStatusPanel(project.state);
    return;
  }
  if (project.state?.status === "rendered") {
    statusChip.textContent = "UPDATE TO APPROVE";
    statusChip.className = "draft-chip active-chip";
    approvalCheck.checked = false;
    approvalCheck.disabled = false;
    generateButton.disabled = true;
    generateButton.querySelector("span").textContent = "Generate improved versions";
    renderStatusPanel({ ...project.state, status: "outdated" });
    return;
  }
  if (project.state?.status === "failed") {
    statusChip.textContent = "RENDER FAILED";
    approvalCheck.disabled = false;
    generateButton.disabled = !approvalCheck.checked;
    generateButton.querySelector("span").textContent = "Retry all exports";
    renderStatusPanel(project.state);
    return;
  }
  statusChip.textContent = project.storyboardStatus === "Draft" ? "STORYBOARD DRAFT" : "STORYBOARD READY";
}

function renderStatusPanel(state) {
  renderStatus.hidden = false;
  renderStatus.replaceChildren();
  const isDone = state.status === "rendered";
  const isFailed = state.status === "failed";
  const isOutdated = state.status === "outdated";
  const icon = el("div", "render-icon", isFailed ? "!" : isDone ? "✓" : isOutdated ? "↗" : "↻");
  const copy = el("div", "render-message");
  copy.append(el("h3", "", isDone ? "Your MP4 is ready" : isOutdated ? "Improved exports are ready to build" : isFailed ? "Render needs attention" : "Rendering your final video"));
  const description = isDone
    ? "The new landscape master, native 9:16 portrait version, and both teasers are ready. Audio is normalized and caption size is tailored to each format."
    : isOutdated
      ? "Existing exports are from the earlier cut. Review the updated storyboard and captured assets, then approve to regenerate all four improved versions."
    : isFailed
      ? state.error ?? "The render process did not complete."
      : "Rendering both compositions, then normalizing audio, burning captions, and rebuilding the two teaser cuts.";
  copy.append(el("p", "", description));
  if (!isDone && !isFailed && state.stage) copy.append(el("p", "render-stage", state.stage));
  renderStatus.append(icon, copy);
  if (isDone) {
    const video = document.createElement("video");
    video.className = "render-preview";
    video.controls = true;
    video.preload = "metadata";
    video.src = "/output/aibqs-explainer-final.mp4";
    renderStatus.append(video);
    const link = el("a", "render-link", "Download MP4 ↓");
    link.href = "/output/aibqs-explainer-final.mp4";
    renderStatus.append(link);
    const variants = el("div", "variant-links");
    for (const [label, href] of [
      ["Native portrait 9:16", "/output/aibqs-explainer-vertical.mp4"],
      ["15-second cut", "/output/aibqs-explainer-15s.mp4"],
      ["15-second vertical", "/output/aibqs-explainer-15s-vertical.mp4"],
    ]) {
      const variantLink = el("a", "variant-link", label);
      variantLink.href = href;
      variants.append(variantLink);
    }
    renderStatus.append(variants);
  }
}

async function loadProject() {
  const response = await fetch("/api/project/aibqs", { cache: "no-store" });
  const project = await response.json();
  if (!response.ok) throw new Error(project.error ?? "Could not load project.");
  renderScenes(project.scenes);
  appendBulletList(factsList, project.facts);
  appendBulletList(caveatsList, project.caveats);
  setState(project);
  return project;
}

approvalCheck.addEventListener("change", () => {
  generateButton.disabled = storyboardDirty || !approvalCheck.checked;
});

saveStoryboardButton.addEventListener("click", async () => {
  saveStoryboardButton.disabled = true;
  saveState.textContent = "Saving reviewed headlines…";
  const scenes = [...document.querySelectorAll(".headline-editor")].map((input) => ({
    onScreen: input.value.trim(),
  }));
  try {
    const response = await fetch("/api/project/aibqs/storyboard", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenes }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error ?? "Could not save storyboard edits.");
    storyboardDirty = false;
    await loadProject();
    approvalCheck.checked = false;
    approvalCheck.disabled = false;
    generateButton.disabled = true;
    saveStoryboardButton.disabled = true;
    saveState.textContent = "Saved · review and approve the updated headlines";
  } catch (error) {
    saveStoryboardButton.disabled = false;
    saveState.textContent = error.message || "Could not save storyboard edits.";
  }
});

generateButton.addEventListener("click", async () => {
  if (!approvalCheck.checked) return;
  generateButton.disabled = true;
  generateButton.querySelector("span").textContent = "Starting local render…";
  try {
    const response = await fetch("/api/project/aibqs/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Could not start the render.");
    statusChip.textContent = "RENDERING";
    renderStatusPanel({ status: "rendering", stage: "Starting render pipeline" });
    window.__renderStatusTimer = window.setInterval(async () => {
      try {
        const statusResponse = await fetch("/api/project/aibqs", { cache: "no-store" });
        const project = await statusResponse.json();
        setState(project);
        if (["rendered", "failed"].includes(project.state?.status)) {
          window.clearInterval(window.__renderStatusTimer);
        }
      } catch {
        // A refresh can be retried on the next poll while the render continues.
      }
    }, 2500);
  } catch (error) {
    renderStatusPanel({ status: "failed", error: error.message });
    generateButton.disabled = !approvalCheck.checked;
    generateButton.querySelector("span").textContent = "Retry MP4 render";
  }
});

loadProject().catch((error) => {
  sceneList.replaceChildren(el("div", "empty-card", error.message));
});
