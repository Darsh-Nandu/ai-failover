/** A target refused or failed a request. Throw it from your own targets to say more than a plain error can. */
export class UpstreamError extends Error {
  readonly status: number | undefined;
  readonly reason: string;
  /** True when another target may still answer. */
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, info: { status?: number; reason: string; retryable: boolean; retryAfterMs?: number }) {
    super(message);
    this.name = 'UpstreamError';
    this.status = info.status;
    this.reason = info.reason;
    this.retryable = info.retryable;
    this.retryAfterMs = info.retryAfterMs;
  }
}

/** This target cannot do what was asked, so the next one is tried. It does not count as a failure. */
export class UnsupportedError extends Error {
  override name = 'UnsupportedError';
}

export class TimeoutError extends Error {
  override name = 'TimeoutError';
}
