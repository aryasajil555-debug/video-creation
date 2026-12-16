import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const projectRoot = process.cwd();
export const videosRoot = join(projectRoot, "videos");
export const stageDefinitions = [
  { id: "brief", label: "Brief", description: "Project details and creative direction." },
  { id: "capture", label: "Capture site", description: "Collect page text, design clues, and available media." },
  { id: "source_review", label: "Review source", description: "Check the captured material before using it." },
  { id: "storyboard", label: "Storyboard", description: "Draft and edit the scene plan with the local model." },
  { id: "approval", label: "Approval", description: "Approve this exact storyboard revision." },
  { id: "media", label: "Voice & captions", description: "Prepare narration and timed captions." },
  { id: "footage", label: "AI footage", description: "Generate and review optional ComfyUI video clips." },
  { id: "render", label: "Render", description: "Build the selected video formats." },
  { id: "quality", label: "Quality check", description: "Check output media, captions, and safe areas." },
  { id: "export", label: "Export", description: "Preview and download your deliverables." },
];

export function isProjectId(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(value);
}

export function makeProjectId(name) {
  const slug = String(name ?? "video-project")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "video-project";
  return `${slug}-${randomUUID().slice(0, 8)}`;
}

export function resolveNpx(args) {
  const cli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
  if (existsSync(cli)) return { command: process.execPath, args: [cli, ...args] };
  return { command: process.platform === "win32" ? "npx.cmd" : "npx", args };
}

export function projectDirectory(id) {
  if (!isProjectId(id)) throw new Error("Invalid project ID.");
  const directory = resolve(videosRoot, id);
  if (!directory.startsWith(`${videosRoot}${sep}`)) throw new Error("Invalid project path.");
  return directory;
}

export async function writeJsonAtomic(filePath, value) {
  await mkdir(resolve(filePath, ".."), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  await rename(temporary, filePath);
}

export async function readProject(id) {
  const directory = projectDirectory(id);
  const project = JSON.parse(await readFile(join(directory, "project.json"), "utf8"));
  project.stages ||= {};
  project.stages.footage ||= stageState("skipped", "AI footage is optional; choose generated-video for a scene to enable it.");
  project.approvedGeneratedSceneIds ||= [];
  return project;
}

export async function saveProject(project) {
  project.updatedAt = new Date().toISOString();
  await writeJsonAtomic(join(projectDirectory(project.id), "project.json"), project);
  return project;
}

export async function listProjects() {
  await mkdir(videosRoot, { recursive: true });
  const entries = await readdir(videosRoot, { withFileTypes: true });
  const projects = await Promise.all(entries.filter((entry) => entry.isDirectory() && isProjectId(entry.name)).map(async (entry) => {
    try {
      return await readProject(entry.name);
    } catch {
      return null;
    }
  }));
  return projects.filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function createProject(input) {
  const id = makeProjectId(input.projectName || new URL(input.url).hostname.replace(/^www\./, ""));
  const directory = projectDirectory(id);
  await mkdir(videosRoot, { recursive: true });
  await mkdir(directory, { recursive: false });
  const now = new Date().toISOString();
  const project = {
    schemaVersion: 1,
    id,
    name: input.projectName || new URL(input.url).hostname.replace(/^www\./, ""),
    brief: {
      url: input.url,
      prompt: input.prompt,
      audience: input.audience || "",
      tone: input.tone || "Clear and professional",
      durationSeconds: Number(input.durationSeconds) || 30,
      formats: Array.isArray(input.formats) ? input.formats : ["landscape"],
    },
    status: "ready",
    activeStage: "capture",
    createdAt: now,
    updatedAt: now,
    stages: Object.fromEntries(stageDefinitions.map((stage, index) => [stage.id, {
      status: index === 0 ? "complete" : "waiting",
      message: index === 0 ? "Brief saved locally." : "Waiting for the previous step.",
      updatedAt: now,
    }])),
    outputs: [],
    storyboardRevision: 0,
    approvedRevision: null,
  };
  await saveProject(project);
  return project;
}

export function stageState(status, message, extra = {}) {
  return { status, message, updatedAt: new Date().toISOString(), ...extra };
}

export function validateProjectInput(body) {
  const urlText = typeof body?.url === "string" ? body.url.trim() : "";
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim().slice(0, 5000) : "";
  let url;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:/i.test(urlText) ? urlText : `https://${urlText}`);
  } catch {
    throw new Error("Enter a valid website address.");
  }
  if (!( ["https:", "http:"].includes(url.protocol)) || !url.hostname || url.username || url.password) {
    throw new Error("Use a public HTTP or HTTPS website without embedded credentials.");
  }
  const hostname = url.hostname.toLowerCase();
  const address = hostname.replace(/^\[|\]$/g, "");
  const family = isIP(address);
  const parts = family === 4 ? address.split(".").map(Number) : [];
  const privateV4 = family === 4 && (
    parts[0] === 0 || parts[0] === 10 || parts[0] === 127 || parts[0] >= 224
    || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
    || (parts[0] === 198 && [18, 19].includes(parts[1]))
  );
  const firstV6 = family === 6 ? Number.parseInt(address.split(":")[0] || "0", 16) : 0;
  const nonPublicV6 = family === 6 && (firstV6 < 0x2000 || firstV6 > 0x3fff || address.startsWith("2001:db8:"));
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal") || privateV4 || nonPublicV6) {
    throw new Error("Local and private website addresses are not supported.");
  }
  if (!prompt) throw new Error("Describe the video you want to make.");
  const duration = Number(body.durationSeconds);
  if (!Number.isInteger(duration) || duration < 15 || duration > 180) throw new Error("Choose a duration between 15 and 180 seconds.");
  const allowedFormats = new Set(["landscape", "portrait", "square"]);
  const formats = Array.isArray(body.formats) ? [...new Set(body.formats.filter((format) => allowedFormats.has(format)))] : [];
  if (!formats.length) throw new Error("Select at least one video format.");
  return {
    url: url.href,
    prompt,
    audience: typeof body.audience === "string" ? body.audience.trim().slice(0, 180) : "",
    projectName: typeof body.projectName === "string" ? body.projectName.trim().slice(0, 80) : "",
    tone: typeof body.tone === "string" ? body.tone.trim().slice(0, 80) : "Clear and professional",
    durationSeconds: duration,
    formats,
  };
}
