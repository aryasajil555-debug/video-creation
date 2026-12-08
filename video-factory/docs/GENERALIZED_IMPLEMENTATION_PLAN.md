# Video Factory — Generalized Implementation Plan

**Status:** Plan only; no implementation work is authorized by this document.  
**Goal:** Build a reusable, local-first URL-to-video application for arbitrary supported websites and briefs. The generic product model, templates, and acceptance criteria are independent of any single example project.

## 1. Current baseline and problem

The existing intake can save briefs into `videos/<slug>/brief.json`, but new briefs do not launch capture or storyboard creation. The current review API, visual allowlist, render-state, filenames, narration/caption paths, duration, and layouts are tied to one demo project. This plan replaces those demo-specific assumptions with project data, shared pipeline services, and reusable video templates. Existing demo work may remain untouched as a separate legacy sample.

## 2. Product flow to build

A new project should move through visible, resumable stages:

1. **Create brief** — URL, product/project label, audience, goal, tone, duration, formats, and optional user-provided assets.
2. **Capture source** — fetch/capture the submitted site, collect text/brand/style/media candidates, and report capture limitations.
3. **Review facts and assets** — show extracted claims with evidence/source references; allow the user to confirm/reject facts and choose usable assets.
4. **Draft storyboard** — Ollama generates a structured draft from the approved brief and evidence; validate duration, scenes, claims, and word count.
5. **Edit and approve** — edit scene copy, narration, visual direction, timing, media choices, and aspect/layout options; record explicit approval against a revision.
6. **Generate media** — TTS, transcript/captions, optional music selection/generation, then reusable composition creation and render.
7. **Quality review** — provide player previews, stage/error logs, captions/SRT, quality report, and aspect-ratio/short-form exports.
8. **Iterate/export** — revisions invalidate prior approval and stale outputs; rerun only affected work where safe.

Every stage must show `not_started`, `running`, `needs_review`, `complete`, or `failed`, with timestamps and actionable errors. Refreshing or restarting the local service must not lose project state.

## 3. Target architecture

### Shared product/application layer

- **Project registry:** a project ID/slug, created time, current stage, status, and paths. List/open/rename/archive projects.
- **Project service:** create/read/update projects and validate stage transitions. No project-specific route or filename assumptions.
- **Pipeline orchestrator:** run a requested stage, persist progress, support retry/cancel, and make outputs idempotent where possible.
- **Provider interfaces:** site capture, text generation, TTS, transcription, music, and render are replaceable adapters. The first implementation can use the installed HyperFrames, Ollama, Kokoro, Whisper, and FFmpeg adapters; no cloud dependency is required.
- **Quality gates:** schema/fact checks, composition checks, audio/video probes, subtitle checks, and human review before publishing.

### Project-scoped data and assets

All generated data and assets live under a project root, not in global demo-specific paths:

```text
videos/<project-id>/
  project.json                 # brief, preferences, current status
  capture/                     # capture result, page text, asset manifest
  facts.json                   # normalized facts with evidence/provenance
  storyboard.json              # canonical, editable scene model + revision
  approvals.json               # who/when/what revision was approved
  media/                       # selected and generated project media
  audio/                       # narration, transcript, captions, music
  compositions/                # generated HyperFrames project(s)
  renders/                     # masters and requested variants
  jobs/                        # bounded logs and per-stage job state
  quality-report.json
```

Keep one canonical structured storyboard. Markdown may be generated for human reading, but it should not be the runtime database or the only source used by the renderer.

### Reusable video templates

- Store project-independent scene components and layout tokens under shared `templates/` (e.g. explainer, product demo, feature overview, social cut).
- A project-level `brand.json` describes approved logo, palette, typography, and asset references; never infer/claim a logo is verified unless evidence supports it.
- Format layouts are template variants: 16:9 and 9:16 are independently composed by responsive scene/layout components, not a blurred export of one master. Other aspect ratios can be added later.
- Composition generation receives a validated storyboard, brand config, selected assets, and format profile. It must not read demo-specific files or contain product-specific URLs, copy, timing, or paths.
- Project media use explicit asset IDs and roles, not hardcoded filenames. Each asset has origin, license/permission note, capture time, dimensions, and selection state.

## 4. Implementation phases

### Phase A — Domain model and project registry

1. Define and version schemas for `project.json`, `facts.json`, `storyboard.json`, approvals, stage/job state, and asset manifests.
2. Add generic project CRUD/list routes and replace the current one-off project route shape with `/api/projects/:projectId`.
3. Route every file access through a project service that validates project IDs and confines paths to the project root.
4. Add a projects dashboard and resume links. Keep any legacy demo route separate from the new generic project routes; do not make migration of that demo a prerequisite.

**Exit criteria:** Tests create two different projects, load each independently, isolate their media/renders/state, and reject path traversal/unknown project IDs.

### Phase B — Generic capture and source-review stage

1. Make intake create a project and advance it to `brief_saved`.
2. Add a capture adapter that accepts only the user-submitted URL and produces a project-local capture manifest.
3. Harden URL fetching: resolve and reject private/reserved IPs, validate every redirect and DNS resolution, defend against rebinding, cap response bytes/time/redirect count, and restrict protocols/content types. Do not fetch arbitrary linked resources without the same policy.
4. Normalize captured page text, brand/style hints, and media into an asset manifest. Treat page content as untrusted data and never execute instructions extracted from it.
5. Let users preview/select or reject candidate facts and assets. Make capture limitations explicit.

**Exit criteria:** A new arbitrary public test URL can be captured safely; failed or blocked capture explains why and leaves the project resumable; tests cover local/private URLs and redirect cases.

### Phase C — Evidence-grounded storyboard and editing

1. Build prompt input from the saved brief plus user-approved facts/evidence, not raw capture text alone.
2. Use Ollama adapter with health/model readiness, timeout, cancellation, model configured from environment, and structured JSON output.
3. Validate generated storyboard against schema and requested duration/format; report unsupported claims as review items rather than silently accepting them.
4. Implement a project-agnostic scene editor for title, on-screen copy, narration, duration, visual direction, and asset selection.
5. Save versioned revisions. Approval is attached to an immutable storyboard revision plus selected assets/settings; edits invalidate approval and generated exports.

**Exit criteria:** Each scene is editable and persists after reload; tests confirm stale approval cannot start a render and every claim can be traced to evidence or marked unverified.

### Phase D — Reusable media pipeline

1. Define provider contracts for TTS, transcription/captioning, and music, with the current local tools as defaults.
2. Store generated media under each project; record voice/model/settings and provenance.
3. Support scene-to-narration synchronization, corrected caption text, downloadable SRT/VTT, caption safe-area presets, and optional human caption edits.
4. Make audio mix settings configurable and run loudness/peak checks; music must not mask speech. Do not claim a mastering target is met until measured.
5. Skip or retry only failed stages without overwriting user-approved inputs.

**Exit criteria:** Two projects can run independently without reading or overwriting each other's audio/transcripts; captions match the final narration and exports include subtitle files.

### Phase E — Generic composition and render/export engine

1. Add shared composition templates/components and profile-driven brand/layout settings.
2. Generate per-project HyperFrames compositions from storyboard JSON plus selected assets.
3. Build native layouts for each requested aspect ratio and derive short-form edits from scene/cut metadata, not fixed timestamps for one example video.
4. Produce only requested output profiles, with project-specific, collision-safe filenames and metadata.
5. Persist subprocess stage, bounded logs, cancellation/retry state, and validated output manifests. Verify every output with FFprobe and filesystem checks before marking complete.

**Exit criteria:** The same template can render two distinct brands with different copy/assets/config, both landscape and portrait variants, with no product-specific references in shared code.

### Phase F — Review, quality assurance, and publishing readiness

1. Add a general review dashboard with storyboard, media, render progress, player previews, outputs, download links, and failure recovery.
2. Run quality checks: fact/source mapping, storyboard/composition consistency, readable safe areas, missing media, duration, resolution/frame rate, audio levels, subtitle presence/timing, and render validity.
3. Add a contact sheet/scene preview, final human approval, and clearly separated draft vs approved vs rendered state.
4. Store title/description/platform metadata per project and support export bundles; publishing integrations are a later optional phase.

**Exit criteria:** A project cannot show “ready” until requested output files pass checks; users can identify and fix a failed gate from the UI.

### Phase G — Prove generality with unrelated projects

1. Use a neutral synthetic fixture for deterministic unit and integration tests; do not seed it with any existing product's branding or content.
2. Validate the workflow with at least two unrelated public websites/products selected for implementation testing, with different brands, imagery, audiences, durations, and format selections.
3. Keep these test projects isolated and disposable; their data must not become shared template defaults.
4. Check shared UI/server/template code for any project-specific route handlers, asset allowlists, filenames, composition paths, or content constants.

**Exit criteria:** Generic tests and two unrelated sample projects pass the same workflow; changing one project cannot affect another; shared modules contain no project-specific runtime coupling.

## 5. UI/API outline

- `POST /api/projects` — create from brief/preferences; return project ID and initial status.
- `GET /api/projects` — list projects and stages.
- `GET/PATCH /api/projects/:id` — read/update project details and preferences.
- `POST /api/projects/:id/capture` — start capture job.
- `GET /api/projects/:id/facts` and `PATCH` — review evidence-backed facts/assets.
- `POST /api/projects/:id/storyboard` — create/regenerate draft; `GET/PATCH` for versioned scenes.
- `POST /api/projects/:id/approvals` — approve a specific revision/settings hash.
- `POST /api/projects/:id/jobs` — start a named pipeline stage; `GET` job status/log summary; `DELETE` to cancel where safe.
- `GET /api/projects/:id/outputs` — validated output manifest with sizes, formats, and download endpoints.

Routes should return structured error codes/messages and must not expose arbitrary filesystem paths. The UI should poll or subscribe to job state without blocking the browser.

## 6. Cross-cutting requirements

- **Human control:** capture/fact review and storyboard approval are distinct gates; no render after edits without reapproval.
- **Factuality:** all product claims link to source evidence or are flagged; sample values remain clearly illustrative.
- **Security:** URL capture is an untrusted-input boundary; protect against SSRF, unsafe redirects, oversized content, malicious HTML, path traversal, and cross-origin state changes.
- **Privacy/local-first:** store project data locally by default; disclose which configured provider receives which content. Never silently upload captured pages/assets.
- **Reliability:** resumable, idempotent stage jobs; atomic state writes; preserve successful outputs on a later-stage failure.
- **Accessibility:** keyboard-accessible editors, readable contrast/type, labels, focus states, and mobile-friendly review UI.
- **Observability:** stage progress, actionable errors, timestamps, tool/model versions, and reproducibility settings.

## 7. Recommended build order

Implement **A → B → C → D → E → F → G**. Do not start with one-off product polish. First create the generic project/data boundary; then connect capture and storyboard end-to-end. Use a neutral fixture for automated checks and two unrelated products to prove the architecture is genuinely reusable.

## 8. Definition of done for the generalized product

A user can create a project from any supported public URL and brief, review source evidence/assets, edit and approve a versioned storyboard, generate audio/captions, render configured landscape and native portrait outputs, review quality results, and download the bundle. All project-specific content and outputs remain isolated. The same shared code handles unrelated products without brand-specific branches.
