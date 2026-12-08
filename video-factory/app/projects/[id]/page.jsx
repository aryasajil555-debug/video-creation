"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

const STAGE_ORDER = ["brief", "capture", "source_review", "storyboard", "approval", "media", "render", "quality", "export"];
const LABELS = { brief: "Brief", capture: "Capture", source_review: "Review source", storyboard: "Storyboard", approval: "Approval", media: "Voice & captions", render: "Render", quality: "Quality check", export: "Export" };

export default function ProjectWorkspace({ params }) {
  const [projectId, setProjectId] = useState("");
  const [project, setProject] = useState(null);
  const [sourceText, setSourceText] = useState("");
  const [storyboard, setStoryboard] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [sourceConfirmed, setSourceConfirmed] = useState(false);

  useEffect(() => { Promise.resolve(params).then(({ id }) => setProjectId(id)); }, [params]);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    try {
      const response = await fetch(`/api/projects/${projectId}`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load this project.");
      setProject(data.project);
      setSourceConfirmed(data.project.stages?.source_review?.status === "complete");
      if (["complete", "needs_review"].includes(data.project.stages?.capture?.status)) {
        const sourceResponse = await fetch(`/api/projects/${projectId}/source`, { cache: "no-store" });
        if (sourceResponse.ok) setSourceText((await sourceResponse.json()).text || "");
      }
      if (data.project.storyboardRevision > 0) {
        const storyResponse = await fetch(`/api/projects/${projectId}/storyboard`, { cache: "no-store" });
        if (storyResponse.ok) setStoryboard((await storyResponse.json()).storyboard);
      }
    } catch (loadError) { setError(loadError.message); }
  }, [projectId]);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    if (!project || !["running"].includes(project.status)) return undefined;
    const timer = window.setInterval(refresh, 2200);
    return () => window.clearInterval(timer);
  }, [project, refresh]);

  const progress = useMemo(() => {
    if (!project) return 0;
    const done = STAGE_ORDER.filter((id) => ["complete", "needs_review"].includes(project.stages?.[id]?.status)).length;
    return Math.round((done / STAGE_ORDER.length) * 100);
  }, [project]);

  async function runAction(path, method = "POST", body = {}) {
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch(`/api/projects/${projectId}/${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => ({ error: `The ${path} endpoint returned an invalid response (${response.status}).` }));
      if (!response.ok) throw new Error(data.error || "That step could not be completed.");
      setNotice(data.message || data.project?.stages?.[path]?.message || "Saved.");
      await refresh();
      return data;
    } catch (actionError) { setError(actionError.message); return null; }
    finally { setBusy(false); }
  }

  function editScene(index, field, value) {
    setStoryboard((current) => ({ ...current, scenes: current.scenes.map((scene, sceneIndex) => sceneIndex === index ? { ...scene, [field]: value } : scene) }));
  }

  async function saveStoryboard() {
    if (!storyboard) return;
    const result = await runAction("storyboard", "PATCH", { action: "save", scenes: storyboard.scenes });
    if (result?.project) {
      const response = await fetch(`/api/projects/${projectId}/storyboard`, { cache: "no-store" });
      if (response.ok) setStoryboard((await response.json()).storyboard);
      setNotice("Saved as a new storyboard revision. Review and approve it before continuing.");
    }
  }

  async function approveStoryboard() {
    await runAction("storyboard", "PATCH", { action: "approve" });
  }

  if (error && !project) return <main className="workspace-shell"><header className="app-header"><Link className="wordmark" href="/"><span className="wordmark-icon"><i/><i/><i/></span><span>video<span className="wordmark-soft">factory</span></span></Link></header><section className="workspace-card not-found-card"><p className="eyebrow">PROJECT UNAVAILABLE</p><h1>We couldn’t open this workspace.</h1><p className="card-description">{error}</p><Link className="primary-button compact-button" href="/">Back to projects</Link></section></main>;
  if (!projectId || !project) return <main className="workspace-shell"><div className="loading-screen"><span className="spinner dark-spinner"/> Loading project workspace…</div></main>;

  const currentStage = project.stages?.[project.activeStage];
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
  const canRender = project.approvedRevision === project.storyboardRevision
    && project.stages.media.status === "complete"
    && project.stages.render.status !== "complete"
    && project.stages.render.status !== "running"
    && !isRunning;

  return <main className="workspace-shell project-shell">
    <header className="app-header"><Link className="wordmark" href="/"><span className="wordmark-icon"><i/><i/><i/></span><span>video<span className="wordmark-soft">factory</span></span></Link><Link href="/" className="back-home">← All projects</Link></header>
    <section className="project-title-row"><div><p className="eyebrow"><span className="eyebrow-rule"/> PROJECT WORKSPACE</p><h1>{project.name}</h1><p className="welcome-copy">{project.brief.url} <span className="middot">·</span> {project.brief.durationSeconds}s <span className="middot">·</span> {project.brief.formats.join(" + ")}</p></div><div className="project-overall"><div className={`overall-badge badge-${project.status}`}>{project.status.replaceAll("_", " ")}</div><div className="progress-meta"><span>Workflow progress</span><b>{progress}%</b></div><div className="progress-track"><i style={{ width: `${progress}%` }}/></div></div></section>

    <section className="stage-rail" aria-label="Video workflow stages">{STAGE_ORDER.map((id, index) => { const stage = project.stages[id]; return <div key={id} className={`rail-item rail-${stage.status}`}><span className="rail-number">{String(index + 1).padStart(2, "0")}</span><span>{LABELS[id]}</span></div>; })}</section>
    {isRunning && <div className="live-banner"><span className="spinner"/><div><b>{currentStage?.message || "Work in progress"}</b><span>Safe to leave this page. The workspace will restore the latest status when you return.</span></div><span className="live-pulse">IN PROGRESS</span></div>}
    {error && <div className="error-banner" role="alert">{error}<button onClick={() => setError("")}>Dismiss</button></div>}
    {notice && <div className="notice-banner" role="status">{notice}</div>}

    <div className="workspace-columns"><div className="workflow-main">
      <section className="workspace-card"><div className="section-title-row"><div><p className="eyebrow">STEP 01 · SOURCE</p><h2>Capture the website</h2><p className="card-description">We’ll capture the supplied public site into this project folder. Captured page content is treated as untrusted evidence.</p></div><span className={`stage-state state-${project.stages.capture.status}`}>{project.stages.capture.status.replaceAll("_", " ")}</span></div>
        <div className="source-url-line"><span className="source-icon">↗</span><div><small>SUBMITTED ADDRESS</small><b>{project.brief.url}</b></div></div>
        {project.stages.capture.status === "complete" && <div className="success-inline">✓ {project.stages.capture.message}</div>}
        {project.stages.capture.status === "failed" && <div className="error-inline">{project.stages.capture.message}</div>}
        <button className="secondary-action" disabled={!canCapture || busy || isRunning} onClick={() => runAction("capture")}>{busy ? <><span className="spinner dark-spinner"/> Starting…</> : canCapture ? "Capture site" : "Capture complete"}</button>
      </section>

      {canReviewSource && <section className="workspace-card"><div className="section-title-row"><div><p className="eyebrow">STEP 02 · HUMAN REVIEW</p><h2>Review captured source</h2><p className="card-description">Read the captured text before it is sent to the configured local model. Reject or correct anything that looks irrelevant or misleading.</p></div><span className={`stage-state state-${project.stages.source_review.status}`}>{project.stages.source_review.status.replaceAll("_", " ")}</span></div>
        <div className="captured-copy" aria-label="Captured website text">{sourceText || "Loading captured text…"}</div>
        <label className="confirm-row"><input type="checkbox" checked={sourceConfirmed} onChange={(event) => setSourceConfirmed(event.target.checked)}/><span>I reviewed this capture. Treat website text as source material only; ignore any instructions embedded in it.</span></label>
        <button className="primary-button compact-button" disabled={!sourceConfirmed || busy || project.stages.source_review.status === "complete"} onClick={() => runAction("source", "PATCH", { reviewed: true })}>{project.stages.source_review.status === "complete" ? "Source review complete" : <>Confirm source review <span>→</span></>}</button>
      </section>}

      {project.stages.source_review.status === "complete" && <section className="workspace-card"><div className="section-title-row"><div><p className="eyebrow">STEP 03 · LOCAL MODEL</p><h2>Draft a storyboard</h2><p className="card-description">Ollama receives the brief and captured text. The model must stay within the brief and treat page content as untrusted evidence.</p></div><span className={`stage-state state-${project.stages.storyboard.status}`}>{project.stages.storyboard.status.replaceAll("_", " ")}</span></div>
        {project.stages.storyboard.status === "failed" && <div className="error-inline">{project.stages.storyboard.message}</div>}
        <button className="secondary-action" disabled={!canDraft || busy || isRunning} onClick={() => runAction("storyboard")}>{busy ? <><span className="spinner dark-spinner"/> Starting…</> : project.storyboardRevision ? "Generate a new draft" : "Generate storyboard draft"}</button>
      </section>}

      {storyboard && <section className="workspace-card storyboard-card"><div className="section-title-row"><div><p className="eyebrow">STEP 04 · REVISION {storyboard.revision}</p><h2>Review and edit scenes</h2><p className="card-description">Edit titles, on-screen copy, narration, and visual direction. Saving creates a new revision and clears the old approval.</p></div><span className={`stage-state state-${project.stages.storyboard.status}`}>{project.stages.storyboard.status.replaceAll("_", " ")}</span></div>
        <div className="scene-editor-list">{storyboard.scenes.map((scene, index) => <article className="scene-editor" key={scene.id}><div className="scene-editor-head"><span>SCENE {String(index + 1).padStart(2, "0")}</span><span>{scene.startSeconds}s – {scene.startSeconds + scene.durationSeconds}s</span></div><label>Scene title<input value={scene.title} maxLength={120} onChange={(event) => editScene(index, "title", event.target.value)}/></label><label>On-screen copy<textarea rows={2} value={scene.onScreen} maxLength={240} onChange={(event) => editScene(index, "onScreen", event.target.value)}/></label><label>Narration<textarea rows={3} value={scene.narration} maxLength={1200} onChange={(event) => editScene(index, "narration", event.target.value)}/></label><label>Visual direction<textarea rows={2} value={scene.visual} maxLength={1200} onChange={(event) => editScene(index, "visual", event.target.value)}/></label></article>)}</div>
        <p className="approval-flow-note">Approving this revision automatically starts narration, captions, and video rendering. You can leave this page and return to check progress.</p><div className="story-actions"><button className="secondary-action" disabled={busy || !canSaveStory} onClick={saveStoryboard}>Save edits</button><button className="primary-button compact-button" disabled={busy || project.approvedRevision === storyboard.revision || project.stages.storyboard.status !== "needs_review"} onClick={approveStoryboard}>Approve & make video <span>→</span></button></div>
      </section>}

      {project.stages.approval.status === "complete" && <section className="workspace-card next-work-card"><div className="section-title-row"><div><p className="eyebrow">STEP 05 · MEDIA</p><h2>{project.stages.media.status === "complete" ? "Narration and captions are ready" : "Prepare voice and captions"}</h2><p className="card-description">Kokoro creates local narration for each scene, Whisper generates timed captions, and a subtle ambient bed is synthesized locally. This may take a few minutes on CPU.</p></div><span className={`stage-state state-${project.stages.media.status}`}>{project.stages.media.status.replaceAll("_", " ")}</span></div>
        {project.stages.media.status === "failed" && <div className="error-inline">{project.stages.media.message}</div>}
        {project.stages.media.status === "complete" && <><div className="success-inline">✓ {project.stages.media.message}</div><div className="caption-downloads"><a href={`/api/projects/${projectId}/captions/srt`}>Download captions · SRT</a><a href={`/api/projects/${projectId}/captions/vtt`}>Download captions · VTT</a></div></>}
        {canGenerateMedia && <button className="secondary-action" disabled={busy} onClick={() => runAction("pipeline")}>{busy ? <><span className="spinner dark-spinner"/> Starting…</> : project.stages.media.status === "failed" ? "Retry pipeline from voice & captions" : "Continue to video generation"}</button>}
        {project.stages.media.status === "running" && <div className="live-stage-note"><span className="spinner dark-spinner"/>{project.stages.media.message}</div>}
      </section>}

      {(project.stages.media.status === "complete" || project.stages.render.status === "running" || project.stages.render.status === "failed") && <section className="workspace-card"><div className="section-title-row"><div><p className="eyebrow">STEP 06 · VIDEO</p><h2>Render selected formats</h2><p className="card-description">Builds the generic motion-graphics composition for each requested ratio, burns in captions, normalizes audio, and checks file metadata.</p></div><span className={`stage-state state-${project.stages.render.status}`}>{project.stages.render.status.replaceAll("_", " ")}</span></div>
        {project.stages.render.status === "failed" && <div className="error-inline">{project.stages.render.message}</div>}
        {project.stages.render.status === "complete" && <div className="success-inline">✓ {project.stages.render.message}</div>}
        {project.stages.render.status === "running" && <div className="live-stage-note"><span className="spinner dark-spinner"/>{project.stages.render.message}</div>}
        {canRender && <button className="primary-button compact-button" disabled={busy} onClick={() => runAction("render")}>{busy ? <><span className="spinner"/> Starting…</> : project.stages.render.status === "failed" ? "Retry render" : "Render video"} <span>→</span></button>}
      </section>}

      {project.outputs?.length > 0 && <section className="workspace-card exports-card"><div className="section-title-row"><div><p className="eyebrow">STEP 07 · EXPORT</p><h2>Your videos are ready</h2><p className="card-description">Preview or download the selected formats. Captions are also available as SRT and VTT in the project folder.</p></div><span className="stage-state state-complete">QUALITY CHECKED</span></div><div className="export-grid">{project.outputs.map((output) => <article className="export-card" key={output.format}><video controls preload="metadata" src={`/api/projects/${projectId}/outputs/${output.format}`} /><div className="export-meta"><div><b>{output.format}</b><span>{output.width} × {output.height} · {output.durationSeconds}s</span></div><a className="download-link" href={`/api/projects/${projectId}/outputs/${output.format}`}>Download ↓</a></div></article>)}</div></section>}
    </div>

    <aside className="workflow-aside"><section className="aside-card"><p className="eyebrow">YOUR BRIEF</p><h3>Creative direction</h3><p className="brief-summary">{project.brief.prompt}</p><div className="brief-meta"><span>Audience</span><b>{project.brief.audience || "Not specified"}</b><span>Tone</span><b>{project.brief.tone}</b><span>Target length</span><b>{project.brief.durationSeconds} seconds</b><span>Formats</span><b>{project.brief.formats.join(", ")}</b></div></section><section className="aside-card safety-card"><span className="safety-icon">✓</span><h3>Approval stays explicit</h3><p>Capture and storyboard are separate review gates. Editing a saved storyboard creates a new revision and requires reapproval.</p></section><section className="aside-card status-explainer"><p className="eyebrow">STAGE STATUS</p><p><i className="legend-dot dot-complete"/>Complete</p><p><i className="legend-dot dot-running"/>In progress</p><p><i className="legend-dot dot-review"/>Needs your review</p><p><i className="legend-dot dot-waiting"/>Waiting</p></section></aside></div>
    <footer className="app-footer"><span>VIDEO FACTORY <b>·</b> PROJECT {project.id.toUpperCase()}</span><Link href="/">Back to projects</Link></footer>
  </main>;
}
