/**
 * A speech synthesis the provider refused. The message carries the status
 * alone: the reply can quote the text to speak, which is the agent's reply to
 * the user. `reply` is for the setup wizard, which synthesizes a fixed word,
 * and is a getter so that a logger, which writes an error's own fields, omits it.
 */
export class TtsRequestError extends Error {
  readonly httpStatus: number;
  readonly #reply: string;

  constructor(provider: string, httpStatus: number, reply: string) {
    super(`${provider} TTS failed (${httpStatus})`);
    this.httpStatus = httpStatus;
    this.#reply = reply;
  }

  /** What the provider said. */
  get reply(): string {
    return this.#reply;
  }
}
