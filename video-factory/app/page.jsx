"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ReelStage, SHOWCASE_REELS, VideoShowcaseSection } from "./components/VideoShowcase";

const initialBrief = {
  url: "",
  projectName: "",
  prompt: "",
  audience: "",
  tone: "Clear and professional",
  durationSeconds: 30,
  formats: ["landscape"],
};

const WORKFLOW_STEPS = [
  {
    step: "01",
    title: "Drop a Link",
    detail: "Paste your website and tell us what matters most.",
    spec: "START",
  },
  {
    step: "02",
    title: "Check the Facts",
    detail: "Review what we found so every word stays true to you.",
    spec: "REVIEW",
  },
  {
    step: "03",
    title: "Edit the Story",
    detail: "Polish headlines and voiceover until the flow feels right.",
    spec: "SCRIPT",
  },
  {
    step: "04",
    title: "Get Your Video",
    detail: "Export with crisp voice, captions, and music in any size.",
    spec: "READY",
  },
];

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
}

export default function HomePage() {
  const [projects, setProjects] = useState([]);
  const [brief, setBrief] = useState(initialBrief);
  const [error, setError] = useState("");
  const [templateNotice, setTemplateNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [heroReelIndex, setHeroReelIndex] = useState(0);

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

  useEffect(() => {
    refreshProjects();
  }, [refreshProjects]);

  function update(field, value) {
    setBrief((current) => ({ ...current, [field]: value }));
  }

  function toggleFormat(format) {
    setBrief((current) => ({
      ...current,
      formats: current.formats.includes(format)
        ? current.formats.filter((item) => item !== format)
        : [...current.formats, format],
    }));
  }

  function applyTemplate(reel) {
    setBrief({
      url: reel.url,
      projectName: `${reel.title} Cut`,
      prompt: reel.prompt,
      audience: reel.audience,
      tone: reel.tone,
      durationSeconds: reel.durationSeconds,
      formats: [reel.format],
    });
    setTemplateNotice(`Loaded "${reel.title}" (${reel.ratio} · ${reel.durationSeconds}s) preset. Replace the URL with your own site or create as-is.`);
    document.getElementById("create-studio")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function createProject(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(brief),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not create project.");
      window.location.assign(`/projects/${data.project.id}`);
    } catch (createError) {
      setError(createError.message);
      setSaving(false);
    }
  }

  const activeHeroReel = SHOWCASE_REELS[heroReelIndex] || SHOWCASE_REELS[0];

  return (
    <div className="landing-root">
      <header className="nav-bar">
        <div className="page-container nav-inner">
          <Link className="brand-mark" href="/">
            <span className="brand-aperture" aria-hidden="true">
              <span className="brand-aperture-core" />
            </span>
            <span className="brand-text">
              video<span>factory</span>
            </span>
          </Link>

          <nav className="nav-links" aria-label="Primary navigation">
            <a href="#showcase">Showcase</a>
            <a href="#workflow">Workflow</a>
            <a href="#create-studio">Studio</a>
            <a href="#recent-projects">
              Projects
              {projects.length > 0 && <span className="nav-count">{projects.length}</span>}
            </a>
          </nav>

          <div className="nav-right">
            <a className="nav-cta" href="#create-studio">
              New Project
            </a>
          </div>
        </div>
      </header>

      <main>
        <section className="hero-band">
          <div className="hero-flute-glow" aria-hidden="true" />
          <div className="hero-flutes" aria-hidden="true" />
          <div className="hero-center-vignette" aria-hidden="true" />
          <div className="hero-spotlight-rays" aria-hidden="true" />
          <div className="page-container hero-layout">
            <div className="hero-copy-col">
              <h1 className="hero-title">
                <span className="hero-title-tint">Turn Any URL</span>
                <br />
                Into a Cinema-Grade Video.
              </h1>
              <p className="hero-subtitle">
                Paste your link, shape the story, and get a polished video with voice, captions, and music—ready for every screen.
              </p>

              <div className="hero-actions">
                <a className="btn-red-solid" href="#create-studio">
                  Create Your Video <span aria-hidden="true">→</span>
                </a>
                <a className="btn-ghost-dark" href="#showcase">
                  Watch Examples
                </a>
              </div>
            </div>

            <div className="hero-stage-col">
              <div className="hero-reel-switcher" role="tablist" aria-label="Featured showcase reels">
                {SHOWCASE_REELS.map((reel, index) => (
                  <button
                    key={reel.id}
                    type="button"
                    role="tab"
                    aria-selected={heroReelIndex === index}
                    className={`hero-reel-pill ${heroReelIndex === index ? "active" : ""}`}
                    onClick={() => setHeroReelIndex(index)}
                  >
                    <span className="pill-num">{String(index + 1).padStart(2, "0")}</span>
                    <span>{reel.title}</span>
                  </button>
                ))}
              </div>

              <div className="hero-stage-wrap">
                <div className="hero-stage-aura" aria-hidden="true" />
                <ReelStage
                  reel={activeHeroReel}
                  autoPlay
                  showCaptionsDefault
                  onUseTemplate={applyTemplate}
                />
              </div>

              <dl className="hero-specs">
                <div>
                  <dt>SIZES</dt>
                  <dd>Widescreen, Reels, Square</dd>
                </div>
                <div>
                  <dt>SOUND</dt>
                  <dd>Voice + Captions Included</dd>
                </div>
                <div>
                  <dt>CONTROL</dt>
                  <dd>Approve Before Export</dd>
                </div>
              </dl>
            </div>
          </div>
        </section>

        <VideoShowcaseSection onUseTemplate={applyTemplate} />

        <section id="workflow" className="workflow-band" aria-labelledby="workflow-heading">
          <div className="page-container">
            <div className="section-header-dark">
              <div>
                <p className="mono-eyebrow">
                  <span className="red-dot" /> HOW IT WORKS
                </p>
                <h2 id="workflow-heading">Four Simple Steps. Total Control.</h2>
              </div>
              <p className="section-aside-copy">
                Nothing gets published or rendered until you review the story and say go.
              </p>
            </div>

            <div className="workflow-grid">
              {WORKFLOW_STEPS.map((item) => (
                <article key={item.step} className="workflow-card">
                  <div className="workflow-card-top">
                    <span className="workflow-step-num">{item.step}</span>
                    <span className="workflow-spec-tag">{item.spec}</span>
                  </div>
                  <h3>{item.title}</h3>
                  <p>{item.detail}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section id="create-studio" className="studio-band" aria-labelledby="studio-heading">
          <div className="page-container">
            <div className="studio-header">
              <div>
                <p className="studio-eyebrow">
                  <span className="red-dot" /> START HERE
                </p>
                <h2 id="studio-heading">Create Your Next Cut.</h2>
              </div>
              <p className="studio-subtitle">
                Share a website link and a quick note. You review the script before any video is made.
              </p>
            </div>

            <div className="studio-grid">
              <form className="studio-form-card" onSubmit={createProject}>
                <div className="card-topline">
                  <div>
                    <p className="studio-eyebrow">NEW PROJECT · STEP 1</p>
                    <h3>Creative Direction</h3>
                  </div>
                  <span className="studio-badge-outline">QUICK BRIEF</span>
                </div>

                {templateNotice && (
                  <div className="template-banner" role="status">
                    <span>{templateNotice}</span>
                    <button type="button" onClick={() => setTemplateNotice("")} aria-label="Dismiss template notice">
                      ✕
                    </button>
                  </div>
                )}

                <label className="studio-label" htmlFor="url">
                  Website address <span>*</span>
                </label>
                <input
                  id="url"
                  className="studio-input"
                  type="text"
                  inputMode="url"
                  autoCapitalize="none"
                  required
                  value={brief.url}
                  onChange={(event) => update("url", event.target.value)}
                  placeholder="your-product.com or https://your-product.com"
                />
                <p className="studio-hint">
                  Paste any public page you want to turn into a video.
                </p>

                <div className="studio-two-col">
                  <div>
                    <label className="studio-label" htmlFor="project-name">
                      Project name
                    </label>
                    <input
                      id="project-name"
                      className="studio-input"
                      value={brief.projectName}
                      onChange={(event) => update("projectName", event.target.value)}
                      placeholder="Defaults to domain"
                      maxLength={80}
                    />
                  </div>
                  <div>
                    <label className="studio-label" htmlFor="audience">
                      Target audience
                    </label>
                    <input
                      id="audience"
                      className="studio-input"
                      value={brief.audience}
                      onChange={(event) => update("audience", event.target.value)}
                      placeholder="Who should watch?"
                      maxLength={180}
                    />
                  </div>
                </div>

                <label className="studio-label" htmlFor="prompt">
                  What should the video communicate? <span>*</span>
                </label>
                <textarea
                  id="prompt"
                  className="studio-input studio-textarea"
                  required
                  value={brief.prompt}
                  onChange={(event) => update("prompt", event.target.value)}
                  placeholder="Describe the core product promise, proof points to highlight, and the closing call to action."
                  maxLength={5000}
                />

                <div className="studio-two-col">
                  <div>
                    <label className="studio-label" htmlFor="tone">
                      Tone
                    </label>
                    <select
                      id="tone"
                      className="studio-input"
                      value={brief.tone}
                      onChange={(event) => update("tone", event.target.value)}
                    >
                      <option>Clear and professional</option>
                      <option>Warm and approachable</option>
                      <option>Bold and energetic</option>
                      <option>Calm and informative</option>
                    </select>
                  </div>
                  <div>
                    <label className="studio-label" htmlFor="duration">
                      Target duration
                    </label>
                    <select
                      id="duration"
                      className="studio-input"
                      value={brief.durationSeconds}
                      onChange={(event) => update("durationSeconds", Number(event.target.value))}
                    >
                      <option value={15}>15 seconds</option>
                      <option value={30}>30 seconds</option>
                      <option value={60}>60 seconds</option>
                      <option value={90}>90 seconds</option>
                    </select>
                  </div>
                </div>

                <fieldset className="studio-fieldset">
                  <legend>Export formats</legend>
                  <div className="studio-format-grid">
                    {[
                      ["landscape", "Landscape", "16:9"],
                      ["portrait", "Portrait", "9:16"],
                      ["square", "Square", "1:1"],
                    ].map(([value, label, ratio]) => (
                      <label
                        key={value}
                        className={`studio-format-card ${brief.formats.includes(value) ? "selected" : ""}`}
                      >
                        <input
                          type="checkbox"
                          checked={brief.formats.includes(value)}
                          onChange={() => toggleFormat(value)}
                        />
                        <span>
                          <b>{label}</b>
                          <small>{ratio}</small>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                {error && (
                  <div className="studio-error" role="alert">
                    {error}
                  </div>
                )}

                <button className="studio-submit-btn" type="submit" disabled={saving}>
                  {saving ? (
                    <>
                      <span className="spinner" /> Creating project…
                    </>
                  ) : (
                    <>
                      Create project <span aria-hidden="true">→</span>
                    </>
                  )}
                </button>
                <p className="studio-privacy">
                  Private to your workspace · Nothing renders until you approve
                </p>
              </form>

              <aside className="studio-aside">
                <section className="studio-dark-card">
                  <p className="mono-eyebrow">
                    <span className="red-dot" /> BUILT FOR CLARITY
                  </p>
                  <h3>
                    Made by AI.
                    <br />
                    <span>Guided by You.</span>
                  </h3>
                  <p>
                    Fast, clean videos without the steep learning curve. Review every scene before you export.
                  </p>
                  <div className="studio-tags">
                    <span>Voiceover</span>
                    <span>Captions</span>
                    <span>Music</span>
                    <span>HD Export</span>
                  </div>
                </section>

                <section id="recent-projects" className="studio-projects-card">
                  <div className="studio-projects-head">
                    <div>
                      <p className="studio-eyebrow">WORKSPACE LIBRARY</p>
                      <h3>Recent Projects</h3>
                    </div>
                    <button
                      className="studio-refresh-btn"
                      type="button"
                      onClick={refreshProjects}
                      aria-label="Refresh projects"
                    >
                      ↻
                    </button>
                  </div>

                  {loading ? (
                    <div className="studio-loading">
                      <span className="spinner dark-spinner" /> Loading projects…
                    </div>
                  ) : projects.length ? (
                    <div className="studio-project-list">
                      {projects.slice(0, 6).map((project) => (
                        <Link className="studio-project-row" href={`/projects/${project.id}`} key={project.id}>
                          <span className="studio-project-initial">
                            {project.name?.slice(0, 1)?.toUpperCase() || "V"}
                          </span>
                          <span className="studio-project-info">
                            <b>{project.name}</b>
                            <small>
                              {project.brief?.url?.replace(/^https?:\/\//, "")} · {formatDate(project.updatedAt)}
                            </small>
                          </span>
                          <span className={`status-tag status-${project.status}`}>
                            {project.status.replaceAll("_", " ")}
                          </span>
                          <span className="row-arrow" aria-hidden="true">
                            ↗
                          </span>
                        </Link>
                      ))}
                    </div>
                  ) : (
                    <div className="studio-empty">
                      <b>No projects yet</b>
                      <span>Create your first brief or load one of the showcase presets above.</span>
                    </div>
                  )}
                </section>
              </aside>
            </div>
          </div>
        </section>
      </main>

      <footer className="site-footer">
        <div className="page-container site-footer-inner">
          <span>
            VIDEO FACTORY <b>·</b> YOUR STORY IN MOTION
          </span>
          <span>Simple. Fast. Always under your control.</span>
        </div>
      </footer>
    </div>
  );
}
