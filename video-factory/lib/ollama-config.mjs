const DEFAULTS = {
  baseUrl: "http://127.0.0.1:11434",
  model: "qwen3.5:9b",
  timeoutMs: 600_000,
  numCtx: 32_768,
  keepAlive: "30m",
};

function positiveInteger(value, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

export function getOllamaConfig(env = process.env) {
  return {
    baseUrl: (env.OLLAMA_BASE_URL || DEFAULTS.baseUrl).replace(/\/$/, ""),
    model: env.OLLAMA_MODEL || DEFAULTS.model,
    timeoutMs: positiveInteger(env.OLLAMA_TIMEOUT_MS, DEFAULTS.timeoutMs, 30_000, 1_800_000),
    numCtx: positiveInteger(env.OLLAMA_NUM_CTX, DEFAULTS.numCtx, 8_192, 131_072),
    keepAlive: env.OLLAMA_KEEP_ALIVE || DEFAULTS.keepAlive,
  };
}
