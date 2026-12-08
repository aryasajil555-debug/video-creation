const form = document.querySelector("#brief-form");
const urlInput = document.querySelector("#url");
const promptInput = document.querySelector("#prompt");
const audienceInput = document.querySelector("#audience");
const projectNameInput = document.querySelector("#project-name");
const count = document.querySelector("#char-count");
const previewDomain = document.querySelector("#preview-domain");
const previewPrompt = document.querySelector("#preview-prompt");
const errorBox = document.querySelector("#form-error");
const saveButton = document.querySelector("#submit-button");
const savedPanel = document.querySelector("#saved-panel");
const savedPath = document.querySelector("#saved-path");
const savedNext = document.querySelector("#saved-next");
const savedReviewLink = document.querySelector("#saved-review-link");
const newProjectButton = document.querySelector("#new-project");

function normalizeWebsiteUrl(value) {
  const trimmed = value.trim();
  if (!trimmed || /^[a-z][a-z\d+.-]*:/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function updatePreview() {
  count.textContent = `${promptInput.value.length} / 5000`;
  previewPrompt.textContent = promptInput.value.trim()
    ? promptInput.value.trim().slice(0, 130) + (promptInput.value.trim().length > 130 ? "…" : "")
    : "Your direction will shape the script, scenes, and visual tone.";

  try {
    const parsedUrl = new URL(normalizeWebsiteUrl(urlInput.value));
    if (["https:", "http:"].includes(parsedUrl.protocol)) {
      previewDomain.textContent = parsedUrl.hostname.replace(/^www\./i, "").toUpperCase();
      return;
    }
  } catch {
    // Keep the quiet placeholder while the URL is incomplete.
  }
  previewDomain.textContent = "YOUR WEBSITE";
}

for (const input of [urlInput, promptInput]) input.addEventListener("input", updatePreview);

document.querySelectorAll('input[name="format"]').forEach((input) => {
  input.addEventListener("change", () => {
    document.querySelectorAll(".format-option").forEach((option) => option.classList.remove("is-selected"));
    input.closest(".format-option").classList.add("is-selected");
  });
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  savedPanel.hidden = true;
  saveButton.disabled = true;
  saveButton.querySelector("span").textContent = "Saving brief…";

  const payload = {
    url: normalizeWebsiteUrl(urlInput.value),
    prompt: promptInput.value.trim(),
    audience: audienceInput.value.trim(),
    projectName: projectNameInput.value.trim(),
    format: new FormData(form).get("format"),
  };
  urlInput.value = payload.url;

  try {
    const response = await fetch("/api/brief", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error ?? "Could not save this brief.");
    savedPath.textContent = `Saved locally to ${result.briefPath}`;
    savedReviewLink.hidden = result.project !== "aibqs";
    savedNext.textContent = result.project === "aibqs"
      ? "The prepared Space BQS review is available. Inspect the captured assets, edit headlines, and approve a new render there."
      : result.next ?? "This brief is saved. Site capture, fact review, and storyboard generation are separate steps and are not yet connected for new projects.";
    savedPanel.hidden = false;
    savedPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (error) {
    errorBox.textContent = error.message || "The local studio could not be reached. Check that the studio server is running.";
    errorBox.hidden = false;
  } finally {
    saveButton.disabled = false;
    saveButton.querySelector("span").textContent = "Save project brief";
  }
});

newProjectButton.addEventListener("click", () => {
  form.reset();
  count.textContent = "0 / 5000";
  previewDomain.textContent = "YOUR WEBSITE";
  previewPrompt.textContent = "Your direction will shape the script, scenes, and visual tone.";
  document.querySelectorAll(".format-option").forEach((option) => option.classList.remove("is-selected"));
  document.querySelector('.format-option input[value="landscape"]').closest(".format-option").classList.add("is-selected");
  savedPanel.hidden = true;
  form.scrollIntoView({ behavior: "smooth", block: "start" });
  urlInput.focus({ preventScroll: true });
});
