/**
 * Runs one Direct client's feed appends one at a time
 * (design/transport/direct-ingress.md → Replies → Write). Writers for one
 * client queue here instead of colliding on its cursor row, where every
 * commit fails each waiting writer with `40001`. In-process: cogmo is one
 * process, so every writer shares one instance; the row lock stays the guard
 * across processes.
 */
export class DirectAppendQueue {
  /** Each client's last queued append, settled once it ends either way. */
  readonly #tails = new Map<string, Promise<void>>();

  /** Run `append` once every append queued before it for the client has ended. */
  run<T>(clientId: string, append: () => Promise<T>): Promise<T> {
    const result = (this.#tails.get(clientId) ?? Promise.resolve()).then(append);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(clientId, tail);
    void tail.then(() => {
      if (this.#tails.get(clientId) === tail) this.#tails.delete(clientId);
    });
    return result;
  }
}
