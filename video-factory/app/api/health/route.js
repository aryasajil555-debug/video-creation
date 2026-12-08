import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const model = process.env.OLLAMA_MODEL || "qwen3.5:9b";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const response = await fetch(`${process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434"}/api/tags`, { signal: controller.signal, cache: "no-store" });
    if (!response.ok) throw new Error(`Ollama responded with HTTP ${response.status}.`);
    const data = await response.json();
    const installed = (data.models || []).some((entry) => entry.name === model || entry.name?.startsWith(`${model}:`));
    return NextResponse.json({ ollama: installed ? "ready" : "model_missing", model, installed });
  } catch (error) {
    return NextResponse.json({ ollama: "offline", model, installed: false, detail: error.name === "AbortError" ? "Ollama health check timed out." : error.message });
  } finally {
    clearTimeout(timer);
  }
}
