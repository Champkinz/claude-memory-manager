/**
 * Guards for a loopback-only file API: defeat DNS-rebinding (attacker page
 * rebinds a hostname to 127.0.0.1 → Host header is the attacker domain) and
 * CSRF via CORS-safelisted "simple" requests (no preflight, but Origin is sent).
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackHost(value: string | null): boolean {
  if (!value) return false;
  // strip a trailing :port (keep IPv6 brackets)
  const host = value.startsWith("[") ? value.replace(/\]:\d+$/, "]") : value.replace(/:\d+$/, "");
  return LOOPBACK_HOSTS.has(host);
}

/** Returns a reason string when the request must be denied (403), else null. */
export function denialReason(req: Request): string | null {
  if (!isLoopbackHost(req.headers.get("host"))) return "non-loopback Host";

  const origin = req.headers.get("origin");
  if (origin !== null) {
    let originHost: string;
    try {
      originHost = new URL(origin).hostname;
    } catch {
      return "bad Origin";
    }
    if (!LOOPBACK_HOSTS.has(originHost)) return "cross-origin request";
  }

  const site = req.headers.get("sec-fetch-site");
  if (req.method !== "GET" && req.method !== "HEAD" && site && site !== "same-origin" && site !== "none") {
    return "cross-site request";
  }
  return null;
}
