const UNPRINTABLE = "unprintable thrown value";

/**
 * A caught value's text: its string `message` when it has one, else the value
 * stringified. Total: reading `message` or stringifying can itself throw (a
 * throwing getter or proxy trap, a revoked proxy, a null-prototype object), and
 * either failure yields a fixed placeholder.
 */
export function messageOf(err: unknown): string {
  if ((typeof err === "object" && err !== null) || typeof err === "function") {
    let message: unknown;
    try {
      message = Reflect.get(err, "message");
    } catch {
      return UNPRINTABLE;
    }
    if (typeof message === "string") return message;
  }
  try {
    return String(err);
  } catch {
    return UNPRINTABLE;
  }
}
