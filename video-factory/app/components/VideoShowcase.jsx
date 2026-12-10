"use client";

import { useEffect, useMemo, useRef, useState } from "react";

export const SHOWCASE_REELS = [
  {
    id: "spacelean",
    title: "Spacelean",
    category: "Product Launch",
    format: "landscape",
    ratio: "16:9",
    resolution: "1920 × 1080",
    fps: 30,
    durationSeconds: 30,
    tone: "Clear and professional",
    url: "https://spacelean.ai/",
    audience: "Construction leads & project directors",
    prompt: "Highlight AI-powered construction scheduling, 80% faster planning, zero manual sequencing, self-healing timelines, and SOC2 Type II enterprise security.",
    accentLabel: "KEYNOTE CUT",
    scenes: [
      {
        id: "01",
        start: 0,
        duration: 7,
        eyebrow: "01 / THE HOOK",
        headline: "We Don't Animate Schedules. We Build Them.",
        metric: "SPACELEAN",
        caption: "Stop wrestling spreadsheets. Build smarter schedules in seconds.",
        theme: "obsidian",
      },
      {
        id: "02",
        start: 7,
        duration: 8,
        eyebrow: "02 / SPEED",
        headline: "80% Faster Planning. Zero Guesswork.",
        metric: "5× FASTER",
        caption: "Smart scheduling keeps every team aligned in real time.",
        theme: "crimson",
      },
      {
        id: "03",
        start: 15,
        duration: 8,
        eyebrow: "03 / EFFORTLESS",
        headline: "Upload Your Plan. Watch It Snap Together.",
        metric: "AUTO-BUILD",
        caption: "One upload turns complex timelines into a clear path.",
        theme: "editorial",
      },
      {
        id: "04",
        start: 23,
        duration: 7,
        eyebrow: "04 / TRUSTED",
        headline: "Plans That Adapt Before Delays Hit.",
        metric: "READY NOW",
        caption: "Spot risks early and keep every launch on track.",
        theme: "obsidian",
      },
    ],
  },
  {
    id: "kinetix-pro",
    title: "Kinetix Pro",
    category: "Hardware & SaaS",
    format: "landscape",
    ratio: "16:9",
    resolution: "1920 × 1080",
    fps: 30,
    durationSeconds: 45,
    tone: "Bold and energetic",
    url: "https://kinetix.studio",
    audience: "Design teams & creative founders",
    prompt: "Showcase bold motion headlines, crisp voiceover, clear captions, and ready-to-share video sizes.",
    accentLabel: "STUDIO FILM",
    scenes: [
      {
        id: "01",
        start: 0,
        duration: 11,
        eyebrow: "01 / MOTION",
        headline: "Designed for Speed. Styled in Black.",
        metric: "PRO CUT",
        caption: "Turn any product page into a sharp, studio-grade story.",
        theme: "crimson",
      },
      {
        id: "02",
        start: 11,
        duration: 12,
        eyebrow: "02 / VOICE & TEXT",
        headline: "Clear Voice. Perfectly Timed Captions.",
        metric: "HD AUDIO",
        caption: "Natural narration paired with clean, easy-to-read subtitles.",
        theme: "obsidian",
      },
      {
        id: "03",
        start: 23,
        duration: 11,
        eyebrow: "03 / EVERY SCREEN",
        headline: "One Story. Every Screen Size.",
        metric: "3 SIZES",
        caption: "Built for widescreen, vertical feeds, and square posts.",
        theme: "editorial",
      },
      {
        id: "04",
        start: 34,
        duration: 11,
        eyebrow: "04 / YOUR CALL",
        headline: "Review Every Word Before You Export.",
        metric: "YOURS",
        caption: "Stay in control from first draft to final cut.",
        theme: "obsidian",
      },
    ],
  },
  {
    id: "pulse-vertical",
    title: "Pulse OS",
    category: "Social Reel",
    format: "portrait",
    ratio: "9:16",
    resolution: "1080 × 1920",
    fps: 30,
    durationSeconds: 15,
    tone: "Bold and energetic",
    url: "https://pulse-os.app",
    audience: "Social & mobile viewers",
    prompt: "Fast 15-second vertical teaser turning product updates into a scroll-stopping reel.",
    accentLabel: "VERTICAL",
    scenes: [
      {
        id: "01",
        start: 0,
        duration: 5,
        eyebrow: "01 / HOOK",
        headline: "Make Every Launch Impossible to Scroll Past.",
        metric: "15 SEC",
        caption: "Made for Reels, Shorts, and fast mobile feeds.",
        theme: "crimson",
      },
      {
        id: "02",
        start: 5,
        duration: 5,
        eyebrow: "02 / PUNCH",
        headline: "Big Headlines. Zero Filler.",
        metric: "SHARP",
        caption: "Bold motion paired with crisp, natural voiceover.",
        theme: "obsidian",
      },
      {
        id: "03",
        start: 10,
        duration: 5,
        eyebrow: "03 / LAUNCH",
        headline: "Share Your Next Big Idea in Motion.",
        metric: "TRY NOW",
        caption: "Create your vertical launch video in minutes.",
        theme: "editorial",
      },
    ],
  },
  {
    id: "vertex-square",
    title: "Vertex Cloud",
    category: "Brand Spotlight",
    format: "square",
    ratio: "1:1",
    resolution: "1080 × 1080",
    fps: 30,
    durationSeconds: 30,
    tone: "Calm and informative",
    url: "https://vertex.dev",
    audience: "Modern product teams",
    prompt: "Clean, high-contrast brand spotlight showing speed, reliability, and effortless launch.",
    accentLabel: "SQUARE",
    scenes: [
      {
        id: "01",
        start: 0,
        duration: 10,
        eyebrow: "01 / SPEED",
        headline: "Instant Answers. Anywhere You Work.",
        metric: "FAST",
        caption: "Built for teams that hate waiting around.",
        theme: "obsidian",
      },
      {
        id: "02",
        start: 10,
        duration: 10,
        eyebrow: "02 / RELIABILITY",
        headline: "Always On. Never in Your Way.",
        metric: "99.9%",
        caption: "Quietly dependable from morning to midnight.",
        theme: "editorial",
      },
      {
        id: "03",
        start: 20,
        duration: 10,
        eyebrow: "03 / START",
        headline: "Start Today. Launch Tonight.",
        metric: "GO LIVE",
        caption: "Go from idea to live product in minutes.",
        theme: "crimson",
      },
    ],
  },
];

function formatTimecode(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  const mins = String(Math.floor(whole / 60)).padStart(2, "0");
  const secs = String(whole % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

function activeSceneForTime(reel, timeSeconds) {
  return reel.scenes.find((scene) => timeSeconds >= scene.start && timeSeconds < scene.start + scene.duration) || reel.scenes[reel.scenes.length - 1];
}

function PlayIcon({ playing }) {
  if (playing) {
    return (
      <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
        <rect x="2.5" y="2" width="3" height="10" rx="0.75" />
        <rect x="8.5" y="2" width="3" height="10" rx="0.75" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
      <path d="M3.2 2.2a.6.6 0 0 1 .9-.52l7.8 4.8a.6.6 0 0 1 0 1.04l-7.8 4.8a.6.6 0 0 1-.9-.52V2.2Z" />
    </svg>
  );
}

export function ReelStage({ reel, autoPlay = false, compact = false, showCaptionsDefault = true, onUseTemplate, onExpand }) {
  const [playing, setPlaying] = useState(autoPlay);
  const [currentTime, setCurrentTime] = useState(0);
  const [captionsOn, setCaptionsOn] = useState(showCaptionsDefault);
  const lastTickRef = useRef(null);

  useEffect(() => {
    setCurrentTime(0);
    setPlaying(autoPlay);
  }, [reel.id, autoPlay]);

  useEffect(() => {
    if (!playing) {
      lastTickRef.current = null;
      return undefined;
    }
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (reduced) return undefined;

    let frameId;
    const step = (timestamp) => {
      if (lastTickRef.current !== null) {
        const delta = (timestamp - lastTickRef.current) / 1000;
        setCurrentTime((prev) => {
          const next = prev + delta;
          return next >= reel.durationSeconds ? 0 : next;
        });
      }
      lastTickRef.current = timestamp;
      frameId = window.requestAnimationFrame(step);
    };
    frameId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(frameId);
  }, [playing, reel.durationSeconds]);

  const activeScene = useMemo(() => activeSceneForTime(reel, currentTime), [reel, currentTime]);
  const progressPct = Math.min(100, (currentTime / reel.durationSeconds) * 100);
  const sceneElapsed = Math.max(0, currentTime - activeScene.start);
  const sceneProgressPct = Math.min(100, (sceneElapsed / activeScene.duration) * 100);

  function scrubTo(event) {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    setCurrentTime(ratio * reel.durationSeconds);
  }

  return (
    <div className={`reel-stage ${compact ? "reel-stage-compact" : ""} reel-format-${reel.format}`}>
      <div className={`reel-viewport theme-${activeScene.theme} ${playing ? "is-playing" : "is-paused"}`}>
        <div className="reel-grid-overlay" aria-hidden="true" />
        <div className="reel-glow" aria-hidden="true" />
        <div className="reel-scanline" aria-hidden="true" style={{ transform: `translateX(${sceneProgressPct - 100}%)` }} />

        <div className="reel-hud-top">
          <div className="reel-badge-group">
            <span className="reel-rec-badge">
              <span className={`reel-rec-dot ${playing ? "live" : ""}`} />
              {reel.accentLabel}
            </span>
            <span className="reel-spec-pill">{reel.ratio}</span>
          </div>
          <div className="reel-hud-actions">
            <button
              type="button"
              className={`reel-chip-btn ${captionsOn ? "active" : ""}`}
              onClick={() => setCaptionsOn((prev) => !prev)}
              aria-pressed={captionsOn}
            >
              CC
            </button>
            {onExpand && (
              <button type="button" className="reel-chip-btn" onClick={() => onExpand(reel)} aria-label={`Open ${reel.title} in theater view`}>
                Expand
              </button>
            )}
          </div>
        </div>

        <div className="reel-canvas-body" key={activeScene.id}>
          <div className="reel-scene-meta">
            <span className="reel-eyebrow">{activeScene.eyebrow}</span>
            <span className="reel-metric-chip">{activeScene.metric}</span>
          </div>
          <h3 className="reel-headline">{activeScene.headline}</h3>
          <div className="reel-waveform" aria-hidden="true">
            {Array.from({ length: 18 }).map((_, index) => (
              <span key={index} style={{ animationDelay: `${index * 65}ms` }} />
            ))}
          </div>
        </div>

        {captionsOn && (
          <div className="reel-caption-bar" aria-live="off">
            <span>{activeScene.caption}</span>
          </div>
        )}

        <div className="reel-hud-bottom">
          <span>{reel.title.toUpperCase()}</span>
          <span>SCENE {activeScene.id} / {String(reel.scenes.length).padStart(2, "0")}</span>
        </div>
      </div>

      <div className="reel-controls">
        <button
          type="button"
          className="reel-play-btn"
          onClick={() => setPlaying((prev) => !prev)}
          aria-label={playing ? `Pause ${reel.title} preview` : `Play ${reel.title} preview`}
        >
          <PlayIcon playing={playing} />
        </button>

        <div
          className="reel-scrubber"
          role="slider"
          tabIndex={0}
          aria-label={`${reel.title} timeline`}
          aria-valuemin={0}
          aria-valuemax={reel.durationSeconds}
          aria-valuenow={Math.round(currentTime)}
          onClick={scrubTo}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") setCurrentTime((t) => Math.min(reel.durationSeconds, t + 2));
            if (event.key === "ArrowLeft") setCurrentTime((t) => Math.max(0, t - 2));
          }}
        >
          <div className="reel-scrubber-track">
            <div className="reel-scrubber-fill" style={{ width: `${progressPct}%` }} />
            {reel.scenes.slice(1).map((scene) => (
              <span
                key={scene.id}
                className="reel-scrubber-tick"
                style={{ left: `${(scene.start / reel.durationSeconds) * 100}%` }}
              />
            ))}
          </div>
        </div>

        <span className="reel-timecode">
          {formatTimecode(currentTime)} / {formatTimecode(reel.durationSeconds)}
        </span>

        {onUseTemplate && (
          <button type="button" className="reel-template-btn" onClick={() => onUseTemplate(reel)}>
            Use style →
          </button>
        )}
      </div>

      {!compact && (
        <div className="reel-scene-strip" role="tablist" aria-label="Jump to scene">
          {reel.scenes.map((scene) => {
            const isActive = scene.id === activeScene.id;
            return (
              <button
                key={scene.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`reel-scene-tab ${isActive ? "active" : ""}`}
                onClick={() => setCurrentTime(scene.start + 0.05)}
              >
                <span>{scene.id}</span>
                <b>{scene.eyebrow.split("/")[1]?.trim() || scene.eyebrow}</b>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function VideoShowcaseSection({ onUseTemplate }) {
  const [filter, setFilter] = useState("all");
  const [theaterReel, setTheaterReel] = useState(null);

  useEffect(() => {
    if (!theaterReel) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") setTheaterReel(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [theaterReel]);

  const filtered = useMemo(
    () => (filter === "all" ? SHOWCASE_REELS : SHOWCASE_REELS.filter((item) => item.format === filter)),
    [filter],
  );

  return (
    <section id="showcase" className="showcase-band" aria-labelledby="showcase-heading">
      <div className="page-container">
        <div className="section-header-dark">
          <div>
            <p className="mono-eyebrow"><span className="red-dot" /> SEE IT IN ACTION</p>
            <h2 id="showcase-heading">Motion Cuts Built for Clarity and Contrast.</h2>
          </div>
          <div className="filter-pills" role="group" aria-label="Filter examples by video size">
            {[
              ["all", "All"],
              ["landscape", "Widescreen"],
              ["portrait", "Vertical"],
              ["square", "Square"],
            ].map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`filter-pill ${filter === value ? "active" : ""}`}
                onClick={() => setFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="showcase-grid">
          {filtered.map((reel) => (
            <article key={reel.id} className="showcase-card">
              <ReelStage
                reel={reel}
                compact
                autoPlay={false}
                onExpand={(item) => setTheaterReel(item)}
                onUseTemplate={onUseTemplate}
              />
              <div className="showcase-card-meta">
                <div>
                  <div className="showcase-card-title-row">
                    <h3>{reel.title}</h3>
                    <span className="ratio-tag">{reel.ratio}</span>
                  </div>
                  <p>{reel.category} · {reel.durationSeconds}s · {reel.tone}</p>
                </div>
              </div>
            </article>
          ))}
        </div>
      </div>

      {theaterReel && (
        <div
          className="theater-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`${theaterReel.title} showcase theater`}
          onClick={(event) => {
            if (event.target === event.currentTarget) setTheaterReel(null);
          }}
        >
          <div className="theater-dialog">
            <div className="theater-header">
              <div>
                <p className="mono-eyebrow"><span className="red-dot" /> {theaterReel.category.toUpperCase()} · {theaterReel.durationSeconds}S</p>
                <h3>{theaterReel.title}</h3>
              </div>
              <div className="theater-header-actions">
                <button
                  type="button"
                  className="btn-red-solid"
                  onClick={() => {
                    const selected = theaterReel;
                    setTheaterReel(null);
                    onUseTemplate?.(selected);
                  }}
                >
                  Load into Studio →
                </button>
                <button type="button" className="theater-close-btn" onClick={() => setTheaterReel(null)} aria-label="Close theater">
                  ✕
                </button>
              </div>
            </div>
            <ReelStage reel={theaterReel} autoPlay showCaptionsDefault />
          </div>
        </div>
      )}
    </section>
  );
}
