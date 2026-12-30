export interface AttemptSummary {
  provider: string;
  model: string;
  result: 'ok' | 'failed' | 'skipped';
  /** HTTP status of the provider, when it answered. */
  status?: number;
  /** Why it failed or was skipped, such as `rate_limited` or `circuit_open`. */
  reason?: string;
  ms: number;
  /** True when the failure was only practised, and the provider was never asked. */
  practice?: true;
}

/** An error the gateway returns to its caller, in the shape OpenAI clients expect. */
export class GatewayError extends Error {
  readonly status: number;
  readonly type: string;
  readonly code: string;
  readonly headers: Record<string, string>;
  readonly attempts?: AttemptSummary[];

  constructor(
    status: number,
    type: string,
    code: string,
    message: string,
    extra: { headers?: Record<string, string>; attempts?: AttemptSummary[] } = {},
  ) {
    super(message);
    this.status = status;
    this.type = type;
    this.code = code;
    this.headers = extra.headers ?? {};
    this.attempts = extra.attempts;
  }

  toJSON() {
    return {
      error: {
        message: this.message,
        type: this.type,
        code: this.code,
        param: null,
        ...(this.attempts ? { attempts: this.attempts } : {}),
      },
    };
  }
}

export const badRequest = (message: string, code = 'invalid_request') =>
  new GatewayError(400, 'invalid_request_error', code, message);
