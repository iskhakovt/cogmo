/**
 * An upstream service's failed request. The message can quote the reply, so it
 * is for the caller; `loggableError` reads the status and the code.
 *
 * The status is `httpStatus`, not `status`: `isRetriableProviderError` takes
 * `status` for a model provider's.
 */
export class UpstreamError extends Error {
  readonly httpStatus: number | undefined;
  readonly code: string | number | undefined;

  constructor(
    message: string,
    fields: { httpStatus: number | undefined; code?: string | number | undefined },
  ) {
    super(message);
    this.httpStatus = fields.httpStatus;
    this.code = fields.code;
  }
}
