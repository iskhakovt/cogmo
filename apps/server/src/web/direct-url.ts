/**
 * The session close's path, which names a Direct client's address. Imports
 * nothing: `otel.ts` loads it before any instrumented module.
 */

export const DIRECT_SESSION_PATH_RE = /^\/api\/direct\/sessions\/(.+)$/;

/** The close's route, as a log line or a span records it. */
export const DIRECT_SESSION_ROUTE = "/api/direct/sessions/{address}";

/**
 * `url` as a log line may carry it: a session close's as its route template,
 * any other as it is.
 */
export function loggableDirectUrl(url: string): string {
  return namesAddress(url) ? DIRECT_SESSION_ROUTE : url;
}

/** The close's path in any target a client could send for it, a doubled slash or an absolute form included. */
const CLOSE_PATH_RE = /\/direct\/sessions\/./;

/** Whether `url`, a request's target, names an address: as sent, or once its dot segments are resolved. */
export function namesAddress(url: string): boolean {
  return (
    CLOSE_PATH_RE.test(url.split("?", 1)[0] ?? "") ||
    CLOSE_PATH_RE.test(URL.parse(url, "http://localhost")?.pathname ?? "")
  );
}
