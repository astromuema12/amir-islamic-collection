/**
 * Resolve the client IP for rate limiting.
 *
 * `x-forwarded-for` is a comma-separated chain and its left-most value can be
 * supplied by the caller when a proxy appends rather than replaces the header.
 * Prefer `x-real-ip` (set by Vercel and most reverse proxies) and otherwise use
 * the last hop, which is the one populated by the closest trusted proxy.
 */
export function getClientIp(headers: Headers): string {
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }

  return "127.0.0.1";
}
