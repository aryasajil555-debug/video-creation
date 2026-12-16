"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

const STAGE_ORDER = ["brief", "capture", "source_review", "storyboard", "approval", "media", "footage", "render", "quality", "export"];
const LABELS = {
  brief: "Brief",
  capture: "Capture",
  source_review: "Review Source",
  storyboard: "Storyboard",
  approval: "Approval",
  media: "Voice & Captions",
  footage: "AI Clips",
  render: "Render",
  quality: "Quality Check",
  export: "Export",
};

const STAGE_TARGETS = {
  brief: "step-brief-aside",
  capture: "step-capture",
  source_review: "step-source_review",
  storyboard: "step-storyboard",
  approval: "step-storyboard",
  media: "step-media",
  footage: "step-footage",
  render: "step-render",
  quality: "step-render",
  export: "step-export",
};

function jumpTo(elementId) {
  document.getElementById(elementId)?.scrollIntoView({ behavior: "smooth", block: "center" });
}

function getGuidance(project, storyboard) {
  if (!project) return null;
  if (project.status === "running") {
    const stageLabel = LABELS[project.activeStage] || "Processing";
    const stageData = project.stages?.[project.activeStage];
    const hasProgress = Number.isFinite(stageData?.completed) && Number.isFinite(stageData?.total) && stageData.total > 0;
    const pct = hasProgress ? Math.min(96, Math.max(8, Math.round(((stageData.completed + 0.5) / stageData.total) * 100))) : null;
    return {
      tone: "running",
      badge: `WORKING · ${stageLabel.toUpperCase()}`,
      title: stageData?.message || `Working on ${stageLabel}…`,
      detail: "Live updates appear automatically below. Safe to stay or navigate between sections.",
      target: STAGE_TARGETS[project.activeStage] || "step-capture",
      cta: "View Active Step ↓",
      pct,
    };
  }
  if (project.status === "failed") {
    const failedStage = STAGE_ORDER.find((id) => project.stages?.[id]?.status === "failed") || project.activeStage;
    return {
      tone: "failed",
      badge: `STOPPED · ${(LABELS[failedStage] || "STEP").toUpperCase()}`,
      title: `${LABELS[failedStage] || "This step"} ran into an issue`,
      detail: project.stages?.[failedStage]?.message || "Review the step details below and retry.",
      target: STAGE_TARGETS[failedStage] || "step-capture",
      cta: "Jump to Issue ↓",
      pct: null,
    };
  }
  if (project.outputs?.length > 0 && project.stages?.export?.status === "complete") {
    return {
      tone: "complete",
      badge: "ALL DONE",
      title: "Your videos are ready to watch and download",
      detail: "Preview your exports below or download timed SRT and VTT captions.",
      target: "step-export",
      cta: "Go to Exports ↓",
      pct: 100,
    };
  }
  if (project.stages.capture.status === "waiting") {
    return {
      tone: "action",
      badge: "NEXT · STEP 01",
      title: "Start by capturing your website",
      detail: "Pull copy and context from your link so you can review it before scripting.",
      target: "step-capture",
      cta: "Go to Capture ↓",
      pct: null,
    };
  }
  if (project.stages.source_review.status === "needs_review") {
    return {
      tone: "action",
      badge: "YOUR TURN · STEP 02",
      title: "Review the captured website text",
      detail: "Check the extracted text, tick the confirmation box, and unlock script drafting.",
      target: "step-source_review",
      cta: "Review Source ↓",
      pct: null,
    };
  }
  if (project.stages.source_review.status === "complete" && project.storyboardRevision === 0) {
    return {
      tone: "action",
      badge: "NEXT · STEP 03",
      title: "Generate your first storyboard draft",
      detail: "Turn your brief and confirmed source text into an editable scene-by-scene plan.",
      target: "step-storyboard-draft",
      cta: "Create Storyboard ↓",
      pct: null,
    };
  }
  if (storyboard && project.stages.storyboard.status === "needs_review") {
    return {
      tone: "action",
      badge: "YOUR TURN · STEP 04",
      title: `Review & approve Revision ${storyboard.revision}`,
      detail: "Tweak any scene headline, copy, or narration—then click Approve & Make Video.",
      target: "step-storyboard",
      cta: "Review Scenes ↓",
      pct: null,
    };
  }
  if (project.stages.approval.status === "complete" && project.stages.media.status !== "complete") {
    return {
      tone: "action",
      badge: "NEXT · STEP 05",
      title: "Generate voiceover and captions",
      detail: "Create scene narration, timed subtitles, and background music.",
      target: "step-media",
      cta: "Go to Audio ↓",
      pct: null,
    };
  }
  if (project.stages.footage?.status === "needs_review") {
    return {
      tone: "action",
      badge: "YOUR TURN · AI FOOTAGE",
      title: "Review the generated scene clips",
      detail: "Preview each ComfyUI clip, choose which ones belong in the final video, then approve your selection.",
      target: "step-footage",
      cta: "Review AI Clips ↓",
      pct: null,
    };
  }
  const generatedScenes = storyboard?.scenes?.some((scene) => scene.visualMode === "generated-video");
  if (project.stages.media.status === "complete" && generatedScenes && ["ready", "failed"].includes(project.stages.footage?.status)) {
    return {
      tone: "action",
      badge: "NEXT · LOCAL COMFYUI",
      title: "Generate the approved AI video shots",
      detail: "ComfyUI will make silent Wan 2.2 clips for the storyboard scenes marked as AI-generated footage.",
      target: "step-footage",
      cta: "Go to AI Clips ↓",
      pct: null,
    };
  }
  if (project.stages.media.status === "complete" && project.stages.render.status !== "complete") {
    return {
      tone: "action",
      badge: "NEXT · STEP 06",
      title: "Render your final videos",
      detail: "Build your finished clips in every selected aspect ratio.",
      target: "step-render",
      cta: "Go to Render ↓",
      pct: null,
    };
  }
  return null;
}

function StageProgressBox({ stage, fallbackLabel }) {
  const hasCounts = Number.isFinite(stage?.completed) && Number.isFinite(stage?.total) && stage.total > 0;
  const pct = hasCounts ? Math.min(96, Math.max(8, Math.round(((stage.completed + 0.5) / stage.total) * 100))) : null;
  return (
    <div className="phase-progress-box" role="status" aria-live="polite">
      <div className="phase-progress-head">
        <span className="phase-progress-label">
          <span className="spinner dark-spinner" />
          <b>{stage?.message || fallbackLabel}</b>
        </span>
        <span className="phase-progress-pct">{pct !== null ? `${pct}%` : "ACTIVE"}</span>
      </div>
      <div className="phase-track">
        {pct !== null ? <i style={{ width: `${pct}%` }} /> : <i className="indeterminate" />}
      </div>
    </div>
  );
}

export default function ProjectWorkspace({ params }) {
  const [projectId, setProjectId] = useState("");
  const [project, setProject] = useState(null);
  const [sourceText, setSourceText] = useState("");
  const [sourceLoaded, setSourceLoaded] = useState(false);
  const [sourceAssets, setSourceAssets] = useState([]);
  const [selectedAssetIds, setSelectedAssetIds] = useState([]);
  const [sourcePages, setSourcePages] = useState([]);
  const [captureDiagnostics, setCaptureDiagnostics] = useState([]);
  const [storyboard, setStoryboard] = useState(null);
  const [timeline, setTimeline] = useState(null);
  const [selectedClipSceneIds, setSelectedClipSceneIds] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [sourceConfirmed, setSourceConfirmed] = useState(false);
  const [narrationSuggestion, setNarrationSuggestion] = useState(null);
  const [suggestionBusyScene, setSuggestionBusyScene] = useState("");

  useEffect(() => {
    Promise.resolve(params).then(({ id }) => setProjectId(id));
  }, [params]);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    try {
      const response = await fetch(`/api/projects/${projectId}`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load this project.");
      setProject(data.project);
      if (data.project.stages?.footage?.status === "needs_review") {
        setSelectedClipSceneIds(data.project.approvedGeneratedSceneIds?.length
          ? data.project.approvedGeneratedSceneIds
          : (data.project.stages.footage.clips || []).filter((clip) => clip.visualRelevance?.status === "evaluated" && clip.visualRelevance.relevant && clip.visualRelevance.motionCheck?.status === "passed").map((clip) => clip.sceneId));
      } else if (data.project.stages?.footage?.status === "complete") {
        setSelectedClipSceneIds(data.project.approvedGeneratedSceneIds || []);
      }
      if (data.project.status !== "running") {
        setNotice((current) => current.startsWith("Storyboard approved.") ? "" : current);
      }
      setSourceConfirmed(data.project.stages?.source_review?.status === "complete");
      if (["complete", "needs_review"].includes(data.project.stages?.capture?.status)) {
        const sourceResponse = await fetch(`/api/projects/${projectId}/source`, { cache: "no-store" });
        if (sourceResponse.ok) {
          const sourceData = await sourceResponse.json();
          setSourceText(sourceData.text || "");
          setSourceAssets(sourceData.assets || []);
          setSourcePages(sourceData.pages || []);
          setCaptureDiagnostics(sourceData.diagnostics || []);
          setSelectedAssetIds(data.project.selectedAssetIds || sourceData.selectedAssetIds || []);
        } else {
          setSourceText("");
          setSourceAssets([]);
          setSourcePages([]);
          setCaptureDiagnostics([]);
        }
        setSourceLoaded(true);
      }
      if (data.project.storyboardRevision > 0) {
        const storyResponse = await fetch(`/api/projects/${projectId}/storyboard`, { cache: "no-store" });
        if (storyResponse.ok) {
          const storyData = await storyResponse.json();
          setStoryboard(storyData.storyboard);
          setTimeline(storyData.timeline);
        }
      }
    } catch (loadError) {
      setError(loadError.message);
    }
  }, [projectId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (!project || !["running"].includes(project.status)) return undefined;
    const timer = window.setInterval(refresh, 850);
    return () => window.clearInterval(timer);
  }, [project, refresh]);

  const progress = useMemo(() => {
    if (!project) return 0;
    const done = STAGE_ORDER.filter((id) => ["complete", "skipped"].includes(project.stages?.[id]?.status)).length;
    return Math.round((done / STAGE_ORDER.length) * 100);
  }, [project]);

  const guidance = useMemo(() => getGuidance(project, storyboard), [project, storyboard]);

  async function runAction(path, method = "POST", body = {}) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/projects/${projectId}/${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({
        error: `The ${path} endpoint returned an invalid response (${response.status}).`,
      }));
      if (!response.ok) throw new Error(data.error || "That step could not be completed.");
      setNotice(data.message || data.project?.stages?.[path]?.message || "Updated.");
      await refresh();
      return data;
    } catch (actionError) {
      setError(actionError.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  function editScene(index, field, value) {
    if (field === "narration" && narrationSuggestion?.sceneIndex === index) setNarrationSuggestion(null);
    setStoryboard((current) => ({
      ...current,
      scenes: current.scenes.map((scene, sceneIndex) => (sceneIndex === index ? { ...scene, [field]: value } : scene)),
    }));
  }

  function editVisualPlan(index, patch) {
    setStoryboard((current) => ({
      ...current,
      scenes: current.scenes.map((scene, sceneIndex) => sceneIndex === index ? { ...scene, ...patch } : scene),
    }));
  }

  function toggleSourceAsset(assetId) {
    setSelectedAssetIds((current) => current.includes(assetId)
      ? current.filter((value) => value !== assetId)
      : [...current, assetId].slice(0, 12));
  }

  function toggleGeneratedClip(sceneId) {
    setSelectedClipSceneIds((current) => current.includes(sceneId)
      ? current.filter((value) => value !== sceneId)
      : [...current, sceneId]);
  }

  function changeVisualMode(index, visualMode) {
    const scene = storyboard?.scenes?.[index];
    const sceneAsset = selectedAssetIds.find((assetId) => scene?.assetIds?.includes(assetId));
    const assetIds = ["source-image", "generated-video"].includes(visualMode) ? (sceneAsset ? [sceneAsset] : []) : [];
    editVisualPlan(index, { visualMode: visualMode === "source-image" && !sceneAsset ? "generated-video" : visualMode, assetIds });
  }

  async function requestNarrationSuggestion(scene, index) {
    setSuggestionBusyScene(scene.id);
    setError("");
    try {
      const response = await fetch(`/api/projects/${projectId}/storyboard/shorten`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sceneId: scene.id, revision: storyboard.revision }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Could not prepare a narration suggestion.");
      setNarrationSuggestion({ sceneIndex: index, original: scene.narration, text: data.suggestion, revision: data.revision });
    } catch (suggestionError) {
      setError(suggestionError.message);
    } finally {
      setSuggestionBusyScene("");
    }
  }

  function useNarrationSuggestion() {
    if (!narrationSuggestion || narrationSuggestion.revision !== storyboard?.revision) return;
    editScene(narrationSuggestion.sceneIndex, "narration", narrationSuggestion.text);
    setNarrationSuggestion(null);
    setNotice("Suggestion placed in the narration editor. Review it, then choose Save edits to create a new revision.");
  }

  async function saveStoryboard() {
    if (!storyboard) return;
    const result = await runAction("storyboard", "PATCH", { action: "save", scenes: storyboard.scenes });
    if (result?.project) {
      const response = await fetch(`/api/projects/${projectId}/storyboard`, { cache: "no-store" });
      if (response.ok) {
        const storyData = await response.json();
        setStoryboard(storyData.storyboard);
        setTimeline(storyData.timeline);
      }
      setNotice("Saved as a new storyboard revision. Review and approve it before continuing.");
    }
  }

  async function approveStoryboard() {
    await runAction("storyboard", "PATCH", { action: "approve" });
  }

  if (error && !project) {
    return (
      <main className="workspace-shell">
        <header className="app-header">
          <Link className="wordmark" href="/">
            <span className="wordmark-icon"><i /><i /><i /></span>
            <span>video<span className="wordmark-soft">factory</span></span>
          </Link>
        </header>
        <section className="workspace-card not-found-card">
          <p className="eyebrow">PROJECT UNAVAILABLE</p>
          <h1>We Couldn’t Open This Workspace.</h1>
          <p className="card-description">{error}</p>
          <Link className="primary-button compact-button" href="/">Back to projects</Link>
        </section>
      </main>
    );
  }

  if (!projectId || !project) {
    return (
      <main className="workspace-shell">
        <div className="loading-screen">
          <span className="spinner dark-spinner" /> Loading project workspace…
        </div>
      </main>
    );
  }

  const isRunning = project.status === "running";
  const canCapture = project.stages.capture.status === "waiting" || project.stages.capture.status === "failed";
  const canReviewSource = project.stages.capture.status === "needs_review" || project.stages.capture.status === "complete";
  const canDraft = project.stages.source_review.status === "complete" && project.stages.storyboard.status !== "running";
  const canSaveStory = storyboard && project.stages.storyboard.status === "needs_review";
  const canGenerateMedia = project.approvedRevision === project.storyboardRevision
    && project.stages.approval.status === "complete"
    && project.stages.media.status !== "complete"
    && project.stages.media.status !== "running"
    && !isRunning;
  const generatedScenesRequired = storyboard?.scenes?.some((scene) => scene.visualMode === "generated-video") === true;
  const canGenerateClips = project.approvedRevision === project.storyboardRevision
    && project.stages.approval.status === "complete"
    && project.stages.media.status === "complete"
    && generatedScenesRequired
    && ["ready", "failed", "needs_review", "complete"].includes(project.stages.footage.status)
    && !isRunning;
  const canRender = project.approvedRevision === project.storyboardRevision
    && project.stages.media.status === "complete"
    && (!generatedScenesRequired || project.stages.footage.status === "complete")
    && project.stages.render.status !== "complete"
    && project.stages.render.status !== "running"
    && !isRunning;
  const failedSceneId = project.stages.media.failedSceneId || `scene-${String(Number(project.stages.media.message?.match(/Scene\s+(\d+)/i)?.[1] || 0)).padStart(2, "0")}`;
  const failedSceneIndex = project.stages.media.status === "failed" && project.stages.storyboard.status === "needs_review"
    ? storyboard?.scenes.findIndex((scene) => scene.id === failedSceneId) ?? -1
    : -1;
  const legacyTimingFailure = failedSceneIndex >= 0 && /narration/i.test(project.stages.media.message || "");
  const activeTimeline = timeline?.revision === storyboard?.revision ? timeline : null;

  return (
    <main className="workspace-shell project-shell">
      <header className="app-header">
        <Link className="wordmark" href="/">
          <span className="wordmark-icon"><i /><i /><i /></span>
          <span>video<span className="wordmark-soft">factory</span></span>
        </Link>
        <Link href="/" className="back-home">← All projects</Link>
      </header>

      <section className="project-title-row">
        <div>
          <p className="eyebrow"><span className="eyebrow-rule" /> PROJECT WORKSPACE</p>
          <h1>{project.name}</h1>
          <p className="welcome-copy">
            {project.brief.url} <span className="middot">·</span> {project.brief.durationSeconds}s <span className="middot">·</span> {project.brief.formats.join(" + ")}
          </p>
        </div>
        <div className="project-overall">
          <div className={`overall-badge badge-${project.status}`}>{project.status.replaceAll("_", " ")}</div>
          <div className="progress-meta">
            <span>Overall progress</span>
            <b>{progress}%</b>
          </div>
          <div className="progress-track"><i style={{ width: `${progress}%` }} /></div>
        </div>
      </section>

      <nav className="stage-rail" aria-label="Jump to workflow stage">
        {STAGE_ORDER.map((id, index) => {
          const stage = project.stages[id];
          const isCurrent = project.activeStage === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => jumpTo(STAGE_TARGETS[id])}
              className={`rail-item rail-${stage.status} ${isCurrent ? "rail-current" : ""}`}
              title={`${LABELS[id]}: ${stage.status.replaceAll("_", " ")}`}
            >
              <span className="rail-icon" aria-hidden="true">
                {["complete", "skipped"].includes(stage.status) ? "✓" : stage.status === "running" ? "◌" : stage.status === "failed" ? "!" : String(index + 1).padStart(2, "0")}
              </span>
              <span>{LABELS[id]}</span>
            </button>
          );
        })}
      </nav>

      {guidance && (
        <section className={`workflow-focus-card focus-${guidance.tone}`} aria-live="polite">
          <div className="focus-copy">
            <span className="focus-badge">{guidance.badge}</span>
            <h2>{guidance.title}</h2>
            <p>{guidance.detail}</p>
            {guidance.tone === "running" && (
              <div className="phase-track focus-track">
                {guidance.pct !== null ? <i style={{ width: `${guidance.pct}%` }} /> : <i className="indeterminate" />}
              </div>
            )}
          </div>
          <button type="button" className="focus-jump-btn" onClick={() => jumpTo(guidance.target)}>
            {guidance.cta}
          </button>
        </section>
      )}

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="banner-dismiss" onClick={() => setError("")}>Dismiss</button>
        </div>
      )}
      {notice && <div className="notice-banner" role="status">{notice}</div>}

      <div className="workspace-columns">
        <div className="workflow-main">
          <section id="step-capture" className={`workspace-card ${project.activeStage === "capture" ? "workspace-card-active" : ""}`}>
            <div className="section-title-row">
              <div>
                <p className="eyebrow">STEP 01 · SOURCE</p>
                <h2>Capture the Website</h2>
                <p className="card-description">We’ll pull text from your website so you can review what goes into your video.</p>
              </div>
              <span className={`stage-state state-${project.stages.capture.status}`}>{project.stages.capture.status.replaceAll("_", " ")}</span>
            </div>
            <div className="source-url-line">
              <span className="source-icon">↗</span>
              <div>
                <small>SUBMITTED ADDRESS</small>
                <b>{project.brief.url}</b>
              </div>
            </div>
            {project.stages.capture.status === "running" && (
              <StageProgressBox stage={project.stages.capture} fallbackLabel="Capturing website…" />
            )}
            {project.stages.capture.status === "complete" && <div className="success-inline">✓ {project.stages.capture.message}</div>}
            {project.stages.capture.status === "failed" && <div className="error-inline">{project.stages.capture.message}</div>}
            <button className="secondary-action" disabled={!canCapture || busy || isRunning} onClick={() => runAction("capture")}>
              {busy && project.activeStage === "capture"
                ? <><span className="spinner dark-spinner" /> Starting…</>
                : project.stages.capture.status === "failed"
                  ? "Retry Capture"
                  : canCapture
                    ? "Capture Website"
                    : "Capture Complete"}
            </button>
          </section>
  {/* Old pre-redesign workflow markup is intentionally omitted; the pulled page below owns these stages.
      {project.stages.source_review.status === "complete" && <section className="workspace-card"><div className="section-title-row"><div><p className="eyebrow">STEP 03 · LOCAL MODEL</p><h2>Draft a storyboard</h2><p className="card-description">Ollama receives the brief and captured text. The model must stay within the brief and treat page content as untrusted evidence.</p></div><span className={`stage-state state-${project.stages.storyboard.status}`}>{project.stages.storyboard.status.replaceAll("_", " ")}</span></div>
        {project.stages.storyboard.status === "failed" && <><div className="error-inline">{project.stages.storyboard.message}</div>{/timed out/i.test(project.stages.storyboard.message || "") && <p className="approval-flow-note">The local model is installed, but this request did not finish in time—usually because it is loading or the GPU is busy. Let other GPU-heavy work finish, then generate a new draft. The retry keeps the same model and full reviewed source; no lower-quality fallback is used.</p>}</>}
        <button className="secondary-action" disabled={!canDraft || busy || isRunning} onClick={() => runAction("storyboard")}>{busy ? <><span className="spinner dark-spinner"/> Starting…</> : project.storyboardRevision ? "Generate a new draft" : "Generate storyboard draft"}</button>
      </section>}

      {storyboard && <section className="workspace-card storyboard-card"><div className="section-title-row"><div><p className="eyebrow">STEP 04 · REVISION {storyboard.revision}</p><h2>Review and edit scenes</h2><p className="card-description">Edit titles, on-screen copy, narration, and visual direction. Saving creates a new revision and clears the old approval.</p>{activeTimeline && <p className="timeline-sync-note">✓ Voice, captions, music, and visuals share the aligned {activeTimeline.totalDurationSeconds.toFixed(2)}s timeline.</p>}</div><span className={`stage-state state-${project.stages.storyboard.status}`}>{project.stages.storyboard.status.replaceAll("_", " ")}</span></div>
        <div className="scene-editor-list">{storyboard.scenes.map((scene, index) => <article className={`scene-editor${index === failedSceneIndex ? " scene-editor-warning" : ""}`} key={scene.id}><div className="scene-editor-head"><span>SCENE {String(index + 1).padStart(2, "0")}{index === failedSceneIndex ? " · PREVIOUS RUN MISMATCH" : ""}</span><span>{activeTimeline ? activeTimeline.scenes[index].startSeconds : scene.startSeconds}s – {(activeTimeline ? activeTimeline.scenes[index].startSeconds + activeTimeline.scenes[index].durationSeconds : scene.startSeconds + scene.durationSeconds)}s</span></div>{index === failedSceneIndex && <p className="scene-warning-note">The previous run used fixed scene timings. The updated pipeline will align this scene’s timing to the generated voice automatically; no wording change is required to retry.</p>}<label>Scene title<input value={scene.title} maxLength={120} onChange={(event) => editScene(index, "title", event.target.value)}/></label><label>On-screen copy<textarea rows={2} value={scene.onScreen} maxLength={240} onChange={(event) => editScene(index, "onScreen", event.target.value)}/></label><label>Narration<textarea rows={3} value={scene.narration} maxLength={1200} onChange={(event) => editScene(index, "narration", event.target.value)}/></label>{index === failedSceneIndex && <><button className="secondary-action suggestion-button" disabled={Boolean(suggestionBusyScene) || busy} onClick={() => requestNarrationSuggestion(scene, index)}>{suggestionBusyScene === scene.id ? <><span className="spinner dark-spinner"/> Asking local model…</> : narrationSuggestion?.sceneIndex === index ? "Suggest again" : "Suggest shorter narration"}</button>{narrationSuggestion?.sceneIndex === index && narrationSuggestion.revision === storyboard.revision && <div className="narration-suggestion"><p className="suggestion-label">LOCAL MODEL SUGGESTION · REVIEW BEFORE USING</p><p className="suggestion-label">ORIGINAL</p><p className="suggestion-copy">{narrationSuggestion.original}</p><p className="suggestion-label proposed-label">PROPOSED SHORTER VERSION</p><p className="suggestion-copy">{narrationSuggestion.text}</p><p className="suggestion-disclaimer">Compare every claim with the original. The model may omit or change details. Nothing is applied, saved, or approved until you choose.</p><button className="primary-button compact-button" disabled={busy} onClick={useNarrationSuggestion}>Use this suggestion in editor</button></div>}</>}<label>Visual direction<textarea rows={2} value={scene.visual} maxLength={1200} onChange={(event) => editScene(index, "visual", event.target.value)}/></label></article>)}</div>
        <p className="approval-flow-note">After approval, the system measures the generated voice and automatically aligns scene boundaries and pacing. The final runtime can change to keep each narration and its visuals synchronized. You can leave this page while work is running.</p><div className="story-actions"><button className="secondary-action" disabled={busy || !canSaveStory} onClick={saveStoryboard}>Save edits</button><button className="primary-button compact-button" disabled={busy || project.approvedRevision === storyboard.revision || project.stages.storyboard.status !== "needs_review"} onClick={approveStoryboard}>Approve & make video <span>→</span></button></div>
      </section>}

      {(project.stages.approval.status === "complete" || project.stages.media.status === "failed") && <section className="workspace-card next-work-card"><div className="section-title-row"><div><p className="eyebrow">STEP 05 · MEDIA</p><h2>{project.stages.media.status === "complete" ? "Narration and captions are ready" : legacyTimingFailure ? "Previous run stopped — retry with sync" : project.stages.media.status === "failed" && project.stages.storyboard.status === "needs_review" ? "Narration needs review" : project.stages.media.status === "failed" ? "Media preparation stopped" : "Prepare voice and captions"}</h2><p className="card-description">Kokoro creates local narration for each scene, Whisper generates captions from the fitted narration track, and a subtle ambient bed is synthesized to the same runtime. Scene boundaries and voice pacing are aligned automatically.</p></div><span className={`stage-state state-${project.stages.media.status}`}>{project.stages.media.status.replaceAll("_", " ")}</span></div>
        {project.stages.media.status === "failed" && <div className="error-inline">{legacyTimingFailure ? project.stages.media.message : project.stages.media.message.replace("Edit the narration or timing, save, and approve a new storyboard revision.", "Shorten the narration, save, and approve a new revision.")}</div>}
        {legacyTimingFailure && <p className="approval-flow-note">This failure came from the earlier fixed-timing pipeline. The updated pipeline automatically fits voice pacing and scene boundaries to a shared timeline. Click Approve & make video to retry; you only need to edit if you want to change the wording.</p>}
        {project.stages.media.status === "failed" && project.stages.storyboard.status === "needs_review" && !legacyTimingFailure && <p className="approval-flow-note">If the storyboard is still awaiting review, edit and approve a new revision. Audio is never silently cut off.</p>}
        {project.stages.media.status === "failed" && project.stages.storyboard.status !== "needs_review" && <p className="approval-flow-note">Review the error above. If the storyboard is still approved, you can retry media preparation from this page.</p>}
        {project.stages.media.status === "complete" && <><div className="success-inline">✓ {project.stages.media.message}</div><div className="caption-downloads"><a href={`/api/projects/${projectId}/captions/srt`}>Download captions · SRT</a><a href={`/api/projects/${projectId}/captions/vtt`}>Download captions · VTT</a></div></>}
        {canGenerateMedia && <button className="secondary-action" disabled={busy} onClick={() => runAction("pipeline")}>{busy ? <><span className="spinner dark-spinner"/> Starting…</> : project.stages.media.status === "failed" ? "Retry pipeline from voice & captions" : "Continue to video generation"}</button>}
        {project.stages.media.status === "running" && <div className="live-stage-note"><span className="spinner dark-spinner"/>{project.stages.media.message}</div>}
      </section>}
  */}

          {canReviewSource && (
            <section id="step-source_review" className={`workspace-card ${project.activeStage === "source_review" ? "workspace-card-active" : ""}`}>
              <div className="section-title-row">
                <div>
                  <p className="eyebrow">STEP 02 · REVIEW</p>
                  <h2>Review Captured Source</h2>
                  <p className="card-description">Read through the page text below before drafting your script. Confirm once it looks accurate.</p>
                </div>
                <span className={`stage-state state-${project.stages.source_review.status}`}>{project.stages.source_review.status.replaceAll("_", " ")}</span>
              </div>
              <div className="captured-copy" aria-label="Captured website text">
                {sourceText || (sourceLoaded ? "No captured text file was found for this project yet. Retry Step 01 if you want to capture fresh copy." : "Loading captured text…")}
              </div>
              {sourcePages.length > 0 && (
                <div className="source-page-summary" aria-label="Pages used as source evidence">
                  <p className="eyebrow">SOURCE PAGES · FACTS LINK BACK TO THESE PAGES</p>
                  <div className="source-page-chips">{sourcePages.map((page) => <a key={page.url} href={page.url} target="_blank" rel="noreferrer">{page.title || page.url} ↗</a>)}</div>
                </div>
              )}
              {captureDiagnostics.some((event) => event.level === "warning") && (
                <details className="capture-diagnostics">
                  <summary>Capture notes · {captureDiagnostics.filter((event) => event.level === "warning").length} items need attention</summary>
                  <ul>{captureDiagnostics.filter((event) => event.level === "warning").map((event, index) => <li key={`${event.url || event.message}-${index}`}>{event.message}{event.url ? <> · <a href={event.url} target="_blank" rel="noreferrer">source ↗</a></> : null}</li>)}</ul>
                </details>
              )}
              {sourceAssets.length > 0 && (
                <div className="source-asset-review">
                  <div className="asset-review-heading">
                    <div>
                      <p className="eyebrow">CAPTURED WEBSITE IMAGES</p>
                      <p className="card-description">Choose the real product and service images the video may use. Selected images are matched to scenes by their visual descriptions and cited source pages; other scenes use scene-specific AI footage.</p>
                    </div>
                    <span className="asset-count">{selectedAssetIds.length} / {sourceAssets.length} selected</span>
                  </div>
                  <div className="source-asset-grid">
                    {sourceAssets.map((asset) => (
                      <label className={`source-asset-card${selectedAssetIds.includes(asset.assetId) ? " source-asset-selected" : ""}`} key={asset.assetId}>
                        <img src={asset.previewUrl} alt={asset.alt} loading="lazy" />
                        <span className="source-asset-choice"><input type="checkbox" checked={selectedAssetIds.includes(asset.assetId)} onChange={() => toggleSourceAsset(asset.assetId)} /><span>{asset.alt || asset.pageTitle || "Website image"}</span></span>
                        <small>{asset.pageTitle || "Captured source"}</small>
                      </label>
                    ))}
                  </div>
                  <p className="asset-provenance-note">Each image keeps its source URL and page context. Unrelated or decorative assets are filtered and are never assigned to a scene just because they were selected first.</p>
                </div>
              )}
              <label className="confirm-row">
                <input type="checkbox" checked={sourceConfirmed} onChange={(event) => setSourceConfirmed(event.target.checked)} />
                <span>I reviewed this capture and confirm it’s ready to use as source material for the video script.</span>
              </label>
              <button
                className="primary-button compact-button"
                disabled={!sourceConfirmed || busy || project.stages.source_review.status === "complete"}
                onClick={() => runAction("source", "PATCH", { reviewed: true, selectedAssetIds })}
              >
                {project.stages.source_review.status === "complete" ? "✓ Source Review Complete" : <>Confirm Source Review <span>→</span></>}
              </button>
            </section>
          )}

          {project.stages.source_review.status === "complete" && (
            <section id="step-storyboard-draft" className={`workspace-card ${project.activeStage === "storyboard" && !storyboard ? "workspace-card-active" : ""}`}>
              <div className="section-title-row">
                <div>
                  <p className="eyebrow">STEP 03 · SCRIPT</p>
                  <h2>Draft a Storyboard</h2>
                  <p className="card-description">Turn your brief and verified site details into a scene-by-scene script.</p>
                </div>
                <span className={`stage-state state-${project.stages.storyboard.status}`}>{project.stages.storyboard.status.replaceAll("_", " ")}</span>
              </div>
              {project.stages.storyboard.status === "running" && (
                <StageProgressBox stage={project.stages.storyboard} fallbackLabel="Drafting scenes…" />
              )}
              {project.stages.storyboard.status === "failed" && (
                <>
                  <div className="error-inline">{project.stages.storyboard.message}</div>
                  {/timed out/i.test(project.stages.storyboard.message || "") && (
                    <p className="approval-flow-note">The local model is installed, but this request did not finish in time—usually because it is loading or the GPU is busy. Let other GPU-heavy work finish, then generate a new draft. The retry keeps the same model and full reviewed source; no lower-quality fallback is used.</p>
                  )}
                </>
              )}
              <button className="secondary-action" disabled={!canDraft || busy || isRunning} onClick={() => runAction("storyboard")}>
                {busy && project.activeStage === "storyboard"
                  ? <><span className="spinner dark-spinner" /> Starting…</>
                  : project.storyboardRevision
                    ? "Generate a New Draft"
                    : "Generate Storyboard Draft"}
              </button>
            </section>
          )}

          {storyboard && (
            <section id="step-storyboard" className={`workspace-card storyboard-card ${project.activeStage === "storyboard" ? "workspace-card-active" : ""}`}>
              <div className="section-title-row">
                <div>
                  <p className="eyebrow">STEP 04 · REVISION {storyboard.revision}</p>
                  <h2>Review and Edit Scenes</h2>
                  <p className="card-description">Edit titles, on-screen copy, narration, and visual direction. Saving creates a new revision and clears the old approval.</p>
                  {activeTimeline && <p className="timeline-sync-note">✓ Voice, captions, music, and visuals share the aligned {activeTimeline.totalDurationSeconds.toFixed(2)}s timeline.</p>}
                </div>
                <span className={`stage-state state-${project.stages.storyboard.status}`}>{project.stages.storyboard.status.replaceAll("_", " ")}</span>
              </div>
              {storyboard.creativeStrategy && (
                <details className="source-page-summary" open>
                  <summary className="eyebrow">AI CONTENT ANALYSIS · REVIEW BEFORE APPROVAL</summary>
                  <div className="captured-copy">
                    <p><strong>Company:</strong> {storyboard.creativeStrategy.companySummary || "Not specified"}</p>
                    <p><strong>Offerings:</strong> {(storyboard.creativeStrategy.offerings || []).join(" · ") || "Not specified"}</p>
                    <p><strong>Problems addressed:</strong> {(storyboard.creativeStrategy.problemsSolved || []).join(" · ") || "Not specified"}</p>
                    <p><strong>Audience:</strong> {storyboard.creativeStrategy.targetAudience || "Not specified"}</p>
                    <p><strong>Value proposition:</strong> {storyboard.creativeStrategy.valueProposition || "Not specified"}</p>
                    <p><strong>Main message:</strong> {storyboard.creativeStrategy.mainMessage || "Not specified"}</p>
                    <p><strong>Topics:</strong> {(storyboard.creativeStrategy.selectedTopics || []).join(" · ") || "Not specified"}</p>
                    <p><strong>Storyline:</strong> {storyboard.creativeStrategy.storyline || "Not specified"}</p>
                    <p><strong>Call to action:</strong> {storyboard.creativeStrategy.callToAction || "Not specified"}</p>
                    {storyboard.creativeStrategy.evidenceIds?.length > 0 && <p><strong>Supported by:</strong> {storyboard.creativeStrategy.evidenceIds.map((evidenceId) => {
                      const fact = sourcePages.flatMap((page) => page.facts || []).find((item) => item.evidenceId === evidenceId);
                      return fact ? <a key={evidenceId} href={fact.sourceUrl} target="_blank" rel="noreferrer" title={fact.text}>{fact.kind} ↗ </a> : null;
                    })}</p>}
                  </div>
                </details>
              )}
              <div className="scene-editor-list">
                {storyboard.scenes.map((scene, index) => (
                  <article className={`scene-editor${index === failedSceneIndex ? " scene-editor-warning" : ""}`} key={scene.id}>
                    <div className="scene-editor-head">
                      <span>SCENE {String(index + 1).padStart(2, "0")}{index === failedSceneIndex ? " · NEEDS ATTENTION" : ""}</span>
                      <span>{activeTimeline ? activeTimeline.scenes[index].startSeconds : scene.startSeconds}s – {(activeTimeline ? activeTimeline.scenes[index].startSeconds + activeTimeline.scenes[index].durationSeconds : scene.startSeconds + scene.durationSeconds)}s</span>
                    </div>
                    {index === failedSceneIndex && <p className="scene-warning-note">This scene’s narration did not fit its {scene.durationSeconds}-second slot, even after the automatic retry.</p>}
                    <label>
                      Scene title
                      <input value={scene.title} maxLength={120} onChange={(event) => editScene(index, "title", event.target.value)} />
                    </label>
                    <label>
                      On-screen copy
                      <textarea rows={2} value={scene.onScreen} maxLength={240} onChange={(event) => editScene(index, "onScreen", event.target.value)} />
                    </label>
                    <label>
                      Narration
                      <textarea rows={3} value={scene.narration} maxLength={1200} onChange={(event) => editScene(index, "narration", event.target.value)} />
                    </label>
                    {index === failedSceneIndex && (
                      <>
                        <button className="secondary-action suggestion-button" disabled={Boolean(suggestionBusyScene) || busy} onClick={() => requestNarrationSuggestion(scene, index)}>
                          {suggestionBusyScene === scene.id ? <><span className="spinner dark-spinner" /> Asking local model…</> : narrationSuggestion?.sceneIndex === index ? "Suggest again" : "Suggest shorter narration"}
                        </button>
                        {narrationSuggestion?.sceneIndex === index && narrationSuggestion.revision === storyboard.revision && (
                          <div className="narration-suggestion">
                            <p className="suggestion-label">LOCAL MODEL SUGGESTION · REVIEW BEFORE USING</p>
                            <p className="suggestion-label">ORIGINAL</p>
                            <p className="suggestion-copy">{narrationSuggestion.original}</p>
                            <p className="suggestion-label proposed-label">PROPOSED SHORTER VERSION</p>
                            <p className="suggestion-copy">{narrationSuggestion.text}</p>
                            <p className="suggestion-disclaimer">Compare every claim with the original. The model may omit or change details. Nothing is applied, saved, or approved until you choose.</p>
                            <button className="primary-button compact-button" disabled={busy} onClick={useNarrationSuggestion}>Use this suggestion in editor</button>
                          </div>
                        )}
                      </>
                    )}
                    <label>
                      Visual direction
                      <textarea rows={2} value={scene.visual} maxLength={1200} onChange={(event) => editScene(index, "visual", event.target.value)} />
                    </label>
                    <div className="visual-plan-grid">
                      <label>Visual source
                        <select value={scene.visualMode === "inspired-graphic" ? "generated-video" : scene.visualMode || "generated-video"} onChange={(event) => changeVisualMode(index, event.target.value)}>
                          <option value="source-image">Use approved website image</option>
                          <option value="generated-video">Generate AI video with local ComfyUI</option>
                          <option value="kinetic-type">Kinetic typography</option>
                          <option value="data-visualization">Animated diagram</option>
                        </select>
                      </label>
                      {scene.visualMode === "generated-video" && <label>AI generation method
                        <select value={scene.generationStrategy || "auto"} onChange={(event) => editVisualPlan(index, { generationStrategy: event.target.value })}>
                          <option value="auto">Auto · keyframe when available, otherwise direct video</option>
                          <option value="keyframe-to-video">Generate an image keyframe, then animate it</option>
                          <option value="text-to-video">Direct text-to-video</option>
                        </select>
                      </label>}
                      <label>Motion
                        <select value={scene.motionPreset || "ken-burns-in"} onChange={(event) => editVisualPlan(index, { motionPreset: event.target.value })}>
                          <option value="ken-burns-in">Cinematic push in</option><option value="ken-burns-out">Pull back</option><option value="pan-left">Track left</option><option value="pan-right">Track right</option><option value="parallax">Parallax drift</option><option value="draw-on">Draw-on motion</option><option value="kinetic-type">Kinetic typography</option><option value="orbit">Orbiting accents</option>
                        </select>
                      </label>
                      <label>Composition
                        <select value={scene.layoutPreset || "full-bleed"} onChange={(event) => editVisualPlan(index, { layoutPreset: event.target.value })}>
                          <option value="full-bleed">Full-bleed</option><option value="split-left">Split · visual left</option><option value="split-right">Split · visual right</option><option value="editorial">Editorial</option><option value="centered">Centered title</option>
                        </select>
                      </label>
                      <label>Transition
                        <select value={scene.transition || "mask-reveal"} onChange={(event) => editVisualPlan(index, { transition: event.target.value })}>
                          <option value="mask-reveal">Mask reveal</option><option value="push-left">Push left</option><option value="push-right">Push right</option><option value="zoom">Zoom through</option><option value="cut">Clean cut</option>
                        </select>
                      </label>
                    </div>
                    {["source-image", "generated-video"].includes(scene.visualMode) && (
                      <label className="scene-asset-select">{scene.visualMode === "generated-video" ? "Reference image for image-to-video (optional)" : "Approved visual asset"}
                        <select value={scene.assetIds?.[0] || ""} disabled={scene.generationStrategy === "text-to-video"} onChange={(event) => editVisualPlan(index, { assetIds: event.target.value ? [event.target.value] : [], visualMode: scene.visualMode === "generated-video" ? "generated-video" : event.target.value ? "source-image" : "generated-video" })}>
                          <option value="">{scene.visualMode === "generated-video" ? "Generate from text only…" : "Choose a captured image…"}</option>
                          {sourceAssets.filter((asset) => selectedAssetIds.includes(asset.assetId)).map((asset) => <option key={asset.assetId} value={asset.assetId}>{asset.pageTitle ? `${asset.pageTitle} — ` : ""}{asset.alt || asset.description || "Website image"}</option>)}
                        </select>
                      </label>
                    )}
                    {scene.evidenceIds?.length > 0 && (
                      <div className="scene-evidence-list"><span>CLAIMS / REFERENCES</span>{scene.evidenceIds.map((evidenceId) => {
                        const fact = sourcePages.flatMap((page) => page.facts || []).find((item) => item.evidenceId === evidenceId);
                        return fact ? <a key={evidenceId} href={fact.sourceUrl} target="_blank" rel="noreferrer" title={fact.text}>{fact.kind} ↗</a> : null;
                      })}</div>
                    )}
                  </article>
                ))}
              </div>
              <p className="approval-flow-note">After approval, the system measures generated voice and automatically aligns scene boundaries and pacing to one shared timeline. Final runtime may change; you can leave this page while work is running.</p>
              <div className="story-actions">
                <button className="secondary-action" disabled={busy || !canSaveStory} onClick={saveStoryboard}>Save Edits</button>
                <button
                  className="primary-button compact-button"
                  disabled={busy || project.approvedRevision === storyboard.revision || project.stages.storyboard.status !== "needs_review"}
                  onClick={approveStoryboard}
                >
                  {project.approvedRevision === storyboard.revision ? "✓ Revision Approved" : <>Approve &amp; Make Video <span>→</span></>}
                </button>
              </div>
            </section>
          )}

          {project.stages.approval.status === "complete" && (
            <section id="step-media" className={`workspace-card next-work-card ${project.activeStage === "media" ? "workspace-card-active" : ""}`}>
              <div className="section-title-row">
                <div>
                  <p className="eyebrow">STEP 05 · AUDIO</p>
                  <h2>{project.stages.media.status === "complete" ? "Narration and Captions Are Ready" : "Prepare Voice and Captions"}</h2>
                  <p className="card-description">Creates voiceover for every scene, timed captions, and subtle background music.{generatedScenesRequired ? " Scenes explicitly marked for local ComfyUI generation will be generated after audio, then paused for clip review." : ""}</p>
                </div>
                <span className={`stage-state state-${project.stages.media.status}`}>{project.stages.media.status.replaceAll("_", " ")}</span>
              </div>
              {project.stages.media.status === "failed" && <div className="error-inline">{project.stages.media.message}</div>}
              {project.stages.media.status === "running" && (
                <StageProgressBox stage={project.stages.media} fallbackLabel="Creating voiceover and captions…" />
              )}
              {project.stages.media.status === "complete" && (
                <>
                  <div className="success-inline">✓ {project.stages.media.message}</div>
                  <div className="caption-downloads">
                    <a href={`/api/projects/${projectId}/captions/srt`}>Download Captions · SRT</a>
                    <a href={`/api/projects/${projectId}/captions/vtt`}>Download Captions · VTT</a>
                  </div>
                </>
              )}
              {canGenerateMedia && (
                <button className="secondary-action" disabled={busy} onClick={() => runAction("pipeline")}>
                  {busy
                    ? <><span className="spinner dark-spinner" /> Starting…</>
                    : project.stages.media.status === "failed"
                      ? "Retry Voice & Captions"
                      : "Continue to Video Generation"}
                </button>
              )}
            </section>
          )}

          {project.stages.media.status === "complete" && (generatedScenesRequired || ["running", "failed", "needs_review", "complete"].includes(project.stages.footage.status)) && (
            <section id="step-footage" className={`workspace-card next-work-card ${project.activeStage === "footage" ? "workspace-card-active" : ""}`}>
              <div className="section-title-row">
                <div>
                  <p className="eyebrow">STEP 06 · LOCAL AI VIDEO</p>
                  <h2>{project.stages.footage.status === "needs_review" ? "Review Generated Clips" : project.stages.footage.status === "complete" ? "AI Clip Selection Approved" : "Generate AI Scene Clips"}</h2>
                  <p className="card-description">ComfyUI creates original scene footage from the approved, text-grounded storyboard. When an explicitly configured SDXL checkpoint is installed, an original keyframe is generated and animated with Wan 2.2 I2V; otherwise the verified Wan T2V workflow is used. Website images remain optional references. Clips are silent; approved narration, captions, and music stay synchronized.</p>
                </div>
                <span className={`stage-state state-${project.stages.footage.status}`}>{project.stages.footage.status.replaceAll("_", " ")}</span>
              </div>
              {project.stages.footage.status === "failed" && <div className="error-inline">{project.stages.footage.message}</div>}
              {project.stages.footage.status === "running" && <StageProgressBox stage={project.stages.footage} fallbackLabel="Generating clips with ComfyUI…" />}
                  {project.stages.footage.status === "ready" && <p className="approval-flow-note">Scene-specific AI video prompts use reviewed website evidence and only the reference image matched to that scene. ComfyUI generation is explicit and each clip must pass relevance review before rendering.</p>}
              {project.stages.footage.status === "needs_review" && (
                <>
                  <p className="approval-flow-note">Preview every generated shot. Each candidate is checked for framewise relevance and real temporal motion; failed or unavailable checks cannot be approved. Retry failed scenes or revise the storyboard before rendering.</p>
                  <div className="generated-clip-review-grid">
                    {(project.stages.footage.clips || []).map((clip) => {
                      const scene = storyboard?.scenes?.find((item) => item.id === clip.sceneId);
                      const clipPassed = clip.visualRelevance?.status === "evaluated" && clip.visualRelevance.relevant && clip.visualRelevance.motionCheck?.status === "passed";
                      return (
                        <article className="generated-clip-card" key={clip.sceneId}>
                          <video controls muted playsInline preload="metadata" src={`/api/projects/${projectId}/clips/${clip.sceneId}`} />
                          <div className="generated-clip-meta">
                            <label className="generated-clip-choice">
                              <input type="checkbox" checked={selectedClipSceneIds.includes(clip.sceneId)} disabled={!clipPassed} onChange={() => toggleGeneratedClip(clip.sceneId)} />
                              <span><b>{scene?.title || clip.sceneId}</b><small>{clip.width} × {clip.height} · {Number(clip.durationSeconds).toFixed(2)}s · seed {clip.seed}</small></span>
                            </label>
                            {clip.sourceAssetId && <small className="clip-reference-note">Image-to-video · approved website reference</small>}
                            {clip.keyframePath && <small className="clip-reference-note">Original AI keyframe → image-to-video</small>}
                            {clip.visualRelevance?.status === "evaluated" && <small className={clipPassed ? "clip-reference-note" : "error-inline"}>Visual relevance {Math.round(clip.visualRelevance.score * 100)}% · {clip.visualRelevance.reason}</small>}
                            {clip.visualRelevance?.motionCheck && <small className={clipPassed ? "clip-reference-note" : "error-inline"}>Motion check · {clip.visualRelevance.motionCheck.reason} {clip.visualRelevance.motionCheck.meanLumaDelta !== undefined ? `(mean frame delta ${clip.visualRelevance.motionCheck.meanLumaDelta})` : ""}</small>}
                            {clip.visualRelevance?.status !== "evaluated" && <small className="error-inline">Automatic visual check unavailable · {clip.visualRelevance?.reason || "no assessment"}</small>}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                  <div className="story-actions">
                    <button className="secondary-action" disabled={busy || isRunning} onClick={() => runAction("clips")}>{busy ? <><span className="spinner dark-spinner" /> Starting…</> : "Regenerate AI Clips"}</button>
                    <button className="primary-button compact-button" disabled={busy || isRunning || (project.stages.footage.clips || []).some((clip) => clip.visualRelevance?.status !== "evaluated" || !clip.visualRelevance.relevant || clip.visualRelevance.motionCheck?.status !== "passed") || selectedClipSceneIds.length !== storyboard?.scenes?.filter((scene) => scene.visualMode === "generated-video").length} onClick={() => runAction("clips", "PATCH", { action: "approve", sceneIds: selectedClipSceneIds })}>Approve {selectedClipSceneIds.length} Clip{selectedClipSceneIds.length === 1 ? "" : "s"} <span>→</span></button>
                  </div>
                </>
              )}
              {project.stages.footage.status === "complete" && (
                <>
                  <div className="success-inline">✓ {project.stages.footage.message}</div>
                  {project.approvedGeneratedSceneIds?.length > 0 && <div className="generated-clip-review-grid">{(project.stages.footage.clips || []).filter((clip) => project.approvedGeneratedSceneIds.includes(clip.sceneId)).map((clip) => <article className="generated-clip-card" key={clip.sceneId}><video controls muted playsInline preload="metadata" src={`/api/projects/${projectId}/clips/${clip.sceneId}`} /><div className="generated-clip-meta"><b>{storyboard?.scenes?.find((scene) => scene.id === clip.sceneId)?.title || clip.sceneId}</b><small>{clip.width} × {clip.height} · {Number(clip.durationSeconds).toFixed(2)}s</small></div></article>)}</div>}
                </>
              )}
              {canGenerateClips && project.stages.footage.status !== "needs_review" && (
                <button className="secondary-action" disabled={busy || isRunning} onClick={() => runAction("clips")}>
                  {busy ? <><span className="spinner dark-spinner" /> Starting…</> : project.stages.footage.status === "failed" ? "Retry AI Clip Generation" : project.stages.footage.status === "complete" ? "Regenerate AI Clips" : "Generate AI Clips"}
                </button>
              )}
            </section>
          )}

          {(project.stages.media.status === "complete" || project.stages.render.status === "running" || project.stages.render.status === "failed") && (
            <section id="step-render" className={`workspace-card ${project.activeStage === "render" || project.activeStage === "quality" ? "workspace-card-active" : ""}`}>
              <div className="section-title-row">
                <div>
                  <p className="eyebrow">STEP 07 · VIDEO</p>
                  <h2>Render Selected Formats</h2>
                  <p className="card-description">Builds your finished videos in every selected size with captions and balanced sound.</p>
                </div>
                <span className={`stage-state state-${project.stages.render.status}`}>{project.stages.render.status.replaceAll("_", " ")}</span>
              </div>
              {project.stages.render.status === "failed" && <div className="error-inline">{project.stages.render.message}</div>}
              {project.stages.render.status === "complete" && <div className="success-inline">✓ {project.stages.render.message}</div>}
              {(project.stages.render.status === "running" || project.stages.quality.status === "running") && (
                <StageProgressBox
                  stage={project.stages.quality.status === "running" ? project.stages.quality : project.stages.render}
                  fallbackLabel="Rendering video…"
                />
              )}
              {canRender && (
                <button className="primary-button compact-button" disabled={busy} onClick={() => runAction("render")}>
                  {busy ? <><span className="spinner" /> Starting…</> : project.stages.render.status === "failed" ? "Retry Render" : "Render Video"} <span>→</span>
                </button>
              )}
            </section>
          )}

          {project.outputs?.length > 0 && (
            <section id="step-export" className={`workspace-card exports-card ${project.activeStage === "export" ? "workspace-card-active" : ""}`}>
              <div className="section-title-row">
                <div>
                  <p className="eyebrow">STEP 08 · EXPORT</p>
                  <h2>Your Videos Are Ready</h2>
                  <p className="card-description">Preview or download the selected formats. Captions are also available as SRT and VTT above.</p>
                </div>
                <span className="stage-state state-complete">QUALITY CHECKED</span>
              </div>
              <div className="export-grid">
                {project.outputs.map((output) => (
                  <article className="export-card" key={output.format}>
                    <video controls preload="metadata" src={`/api/projects/${projectId}/outputs/${output.format}`} />
                    <div className="export-meta">
                      <div>
                        <b>{output.format}</b>
                        <span>{output.width} × {output.height} · {output.durationSeconds}s</span>
                      </div>
                      <a className="download-link" href={`/api/projects/${projectId}/outputs/${output.format}`}>Download ↓</a>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          )}
        </div>

        <aside className="workflow-aside">
          <section id="step-brief-aside" className="aside-card">
            <p className="eyebrow">YOUR BRIEF</p>
            <h3>Creative Direction</h3>
            <p className="brief-summary">{project.brief.prompt}</p>
            <div className="brief-meta">
              <span>Audience</span><b>{project.brief.audience || "Not specified"}</b>
              <span>Tone</span><b>{project.brief.tone}</b>
              <span>Target length</span><b>{project.brief.durationSeconds} seconds</b>
              <span>Formats</span><b>{project.brief.formats.join(", ")}</b>
            </div>
          </section>

          <section className="aside-card safety-card">
            <span className="safety-icon">✓</span>
            <h3>Approval Stays Explicit</h3>
            <p>Capture, storyboard, and selected AI clips have separate review gates. Editing a saved storyboard creates a new revision and requires reapproval.</p>
          </section>

          <section className="aside-card status-explainer">
            <p className="eyebrow">STAGE STATUS</p>
            <p><i className="legend-dot dot-complete" />Complete</p>
            <p><i className="legend-dot dot-running" />In progress</p>
            <p><i className="legend-dot dot-review" />Needs your review</p>
            <p><i className="legend-dot dot-waiting" />Waiting</p>
          </section>
        </aside>
      </div>

      <footer className="app-footer">
        <span>VIDEO FACTORY <b>·</b> PROJECT {project.id.toUpperCase()}</span>
        <Link href="/">Back to projects</Link>
      </footer>
    </main>
  );
}
