/**
 * The names of the observation failures a turn didn't cause, which a step's
 * failure keeps after its retries. Pure: the Observer's workflow reads them.
 */

/** `ExtractionUnavailableError`'s name. */
export const EXTRACTION_UNAVAILABLE = "ExtractionUnavailableError";
/** `RetainUnavailableError`'s name. */
export const RETAIN_UNAVAILABLE = "RetainUnavailableError";

/** Whether a step's failure is one not counted against the turn, read from the name it keeps. */
export function isUnavailable(failure: { name: string }): boolean {
  return failure.name === EXTRACTION_UNAVAILABLE || failure.name === RETAIN_UNAVAILABLE;
}
