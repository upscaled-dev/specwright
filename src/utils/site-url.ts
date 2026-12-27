/**
 * Accept a bare host, a full URL, or a trailing-slashed value and reduce it to a bare host.
 * Lowercase hostnames so variants of one site resolve to one credential slot.
 */
export function normalizeSiteUrl(raw: string): string {
  let host = raw.trim().replace(/^https?:\/\//i, "");
  while (host.endsWith("/")) {
    host = host.slice(0, -1);
  }
  return host.toLowerCase();
}

/** Check a normalized host. The URL parser rejects malformed hosts. */
export function isBareSiteHost(host: string): boolean {
  return new URL(`https://${host}`).hostname === host;
}
