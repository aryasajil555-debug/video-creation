"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";

const initialBrief = { url: "", projectName: "", prompt: "", audience: "", tone: "Clear and professional", durationSeconds: 30, formats: ["landscape"] };

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

export default function HomePage() {
  const [projects, setProjects] = useState([]);
  const [brief, setBrief] = useState(initialBrief);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [ollama, setOllama] = useState({ status: "checking", model: "local model" });
  const ollamaIndicator = ollama.status === "model_missing" ? "missing" : ollama.status;

  const refreshProjects = useCallback(async () => {
    try {
      const response = await fetch("/api/projects", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load projects.");
      setProjects(data.projects || []);
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { refreshProjects(); }, [refreshProjects]);
  useEffect(() => {
    fetch("/api/health", { cache: "no-store" }).then((response) => response.json()).then((data) => setOllama({ status: data.ollama, model: data.model })).catch(() => setOllama({ status: "offline", model: "local model" }));
  }, []);

  function update(field, value) { setBrief((current) => ({ ...current, [field]: value })); }
  function toggleFormat(format) {
    setBrief((current) => ({ ...current, formats: current.formats.includes(format) ? current.formats.filter((item) => item !== format) : [...current.formats, format] }));
  }

  async function createProject(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/projects", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(brief) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not create project.");
      window.location.assign(`/projects/${data.project.id}`);
    } catch (createError) {
      setError(createError.message);
      setSaving(false);
    }
  }

  return (
    <main className="workspace-shell">
      <header className="app-header">
        <Link className="wordmark" href="/"><span className="wordmark-icon"><i /><i /><i /></span><span>video<span className="wordmark-soft">factory</span></span></Link>
        <div className="local-pill"><span className={`pulse-dot model-${ollamaIndicator}`} /> LOCAL WORKSPACE <span className="pill-divider" /> {ollama.status === "checking" ? "CHECKING OLLAMA…" : ollama.status === "ready" ? `OLLAMA ONLINE · ${ollama.model} INSTALLED` : ollama.status === "model_missing" ? `MODEL NOT INSTALLED · ${ollama.model}` : "OLLAMA OFFLINE · BRIEFS STILL AVAILABLE"}</div>
      </header>

      <section className="welcome-row">
        <div><p className="eyebrow"><span className="eyebrow-rule" /> YOUR CREATIVE WORKSPACE</p><h1>Make a video from <em>any story.</em></h1><p className="welcome-copy">Start with a public website and a clear brief. Review the source, shape the storyboard, then approve the video before it renders.</p></div>
        <div className="workflow-preview" aria-label="Workflow stages"><span>BRIEF</span><b>→</b><span>SOURCE REVIEW</span><b>→</b><span>STORYBOARD</span><b>→</b><span>VIDEO</span></div>
      </section>

      <section className="home-grid">
        <form className="create-card" onSubmit={createProject}>
          <div className="card-topline"><div><p className="eyebrow">NEW PROJECT</p><h2>Tell us the direction</h2></div><span className="step-count">01 / 04</span></div>
          <label className="field-label" htmlFor="url">Website address <span>*</span></label>
          <input id="url" className="text-input" type="text" inputMode="url" autoCapitalize="none" required value={brief.url} onChange={(event) => update("url", event.target.value)} placeholder="your-product.com or https://your-product.com" />
          <p className="hint">Use a public website you’re authorized to use. We’ll show what was captured before creating a storyboard.</p>
          <div className="two-fields">
            <div><label className="field-label" htmlFor="project-name">Project name</label><input id="project-name" className="text-input" value={brief.projectName} onChange={(event) => update("projectName", event.target.value)} placeholder="Defaults to the website" maxLength={80} /></div>
            <div><label className="field-label" htmlFor="audience">Target audience</label><input id="audience" className="text-input" value={brief.audience} onChange={(event) => update("audience", event.target.value)} placeholder="Who should watch?" maxLength={180} /></div>
          </div>
          <label className="field-label brief-label" htmlFor="prompt">What should the video communicate? <span>*</span></label>
          <textarea id="prompt" className="text-input brief-input" required value={brief.prompt} onChange={(event) => update("prompt", event.target.value)} placeholder="What is the product or idea, what should viewers remember, and what action should they take?" maxLength={5000} />
          <div className="two-fields preferences-row">
            <div><label className="field-label" htmlFor="tone">Tone</label><select id="tone" className="text-input" value={brief.tone} onChange={(event) => update("tone", event.target.value)}><option>Clear and professional</option><option>Warm and approachable</option><option>Bold and energetic</option><option>Calm and informative</option></select></div>
            <div><label className="field-label" htmlFor="duration">Target duration</label><select id="duration" className="text-input" value={brief.durationSeconds} onChange={(event) => update("durationSeconds", Number(event.target.value))}><option value={15}>15 seconds</option><option value={30}>30 seconds</option><option value={60}>60 seconds</option><option value={90}>90 seconds</option></select></div>
          </div>
          <fieldset className="format-picker"><legend>Export formats</legend><div className="format-choices">{[["landscape", "Landscape", "16:9"], ["portrait", "Portrait", "9:16"], ["square", "Square", "1:1"]].map(([value, label, ratio]) => <label key={value} className={`format-choice ${brief.formats.includes(value) ? "selected" : ""}`}><input type="checkbox" checked={brief.formats.includes(value)} onChange={() => toggleFormat(value)} /><span><b>{label}</b><small>{ratio}</small></span></label>)}</div></fieldset>
          {error && <div className="error-banner" role="alert">{error}</div>}
          <button className="primary-button" type="submit" disabled={saving}>{saving ? <><span className="spinner" /> Creating project…</> : <>Create project <span aria-hidden="true">↗</span></>}</button>
          <p className="privacy-line">Saved locally on this machine · No render starts without your approval</p>
        </form>

        <aside className="side-stack">
          <section className="process-card"><div className="process-orbit orbit-a"/><div className="process-orbit orbit-b"/><p className="eyebrow">THE PROCESS</p><h2>Human-guided.<br /><em>Locally processed.</em></h2><p>Each step is visible. Captured material stays reviewable, and edits invalidate prior approval.</p><div className="process-tags"><span>Ollama</span><span>HyperFrames</span><span>Local media tools</span></div></section>
          <section className="projects-card"><div className="projects-heading"><div><p className="eyebrow">YOUR WORK</p><h2>Recent projects</h2></div><button className="text-button" type="button" onClick={refreshProjects} aria-label="Refresh projects">↻</button></div>
            {loading ? <div className="loading-row"><span className="spinner dark-spinner"/> Loading projects…</div> : projects.length ? <div className="project-list">{projects.slice(0, 5).map((project) => <Link className="project-row" href={`/projects/${project.id}`} key={project.id}><span className="project-initial">{project.name?.slice(0, 1)?.toUpperCase() || "V"}</span><span className="project-info"><b>{project.name}</b><small>{project.brief?.url?.replace(/^https?:\/\//, "")} · {formatDate(project.updatedAt)}</small></span><span className={`status-tag status-${project.status}`}>{project.status.replaceAll("_", " ")}</span><span className="row-arrow">↗</span></Link>)}</div> : <div className="empty-projects"><span className="empty-icon">✳</span><b>No projects yet</b><span>Your saved projects will appear here. Create one to begin.</span></div>}
          </section>
        </aside>
      </section>
      <footer className="app-footer"><span>VIDEO FACTORY <b>·</b> LOCAL-FIRST STUDIO</span><span>Facts first. Story next. Render only after review.</span></footer>
    </main>
  );
}
