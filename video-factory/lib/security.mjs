export function isSameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    const requestHost = request.headers.get("host")?.toLowerCase();
    return Boolean(requestHost && parsedOrigin.host.toLowerCase() === requestHost && ["http:", "https:"].includes(parsedOrigin.protocol));
  } catch {
    return false;
  }
}
