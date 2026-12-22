/**
 * A speech synthesis ElevenLabs refused. The message carries the status
 * alone: the reply can quote the text to speak, which is the agent's reply to
 * the user. `reply` is for the setup wizard, which synthesizes a fixed word,
 * and is a getter so that a logger, which writes an error's own fields, omits it.
 */
export class ElevenLabsRequestError extends Error {
  readonly httpStatus: number;
  readonly #reply: string;

  constructor(httpStatus: number, reply: string) {
    super(`ElevenLabs TTS failed (${httpStatus})`);
    this.httpStatus = httpStatus;
    this.#reply = reply;
  }

  /** What ElevenLabs said. */
  get reply(): string {
    return this.#reply;
  }
}
