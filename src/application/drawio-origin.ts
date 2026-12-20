export const DEFAULT_DRAWIO_ORIGIN = "https://embed.diagrams.net";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Validate and canonicalize the configured Draw.io embed origin.
 * - Accepts bare https:// origins (default: https://embed.diagrams.net).
 * - Accepts http:// ONLY for loopback self-hosted development (localhost / 127.0.0.1 / [::1]).
 * - Rejects credentials, non-empty paths, query strings, and fragments.
 */
export function resolveDrawioOrigin(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_DRAWIO_ORIGIN;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid BUILDBOARD_DRAWIO_ORIGIN URL: ${trimmed}`);
  }

  const isHttps = parsed.protocol === "https:";
  const isLocalHttp =
    parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLocalHttp) {
    throw new Error(
      `BUILDBOARD_DRAWIO_ORIGIN must be https:// (or http://localhost / 127.0.0.1 for local self-hosting): ${trimmed}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("BUILDBOARD_DRAWIO_ORIGIN must not contain credentials");
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    throw new Error("BUILDBOARD_DRAWIO_ORIGIN must be a bare origin without a path");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("BUILDBOARD_DRAWIO_ORIGIN must not contain query parameters or fragments");
  }

  return parsed.origin;
}
