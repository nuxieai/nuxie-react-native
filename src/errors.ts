export class NuxieError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NuxieError';
  }
}

export interface WebFunnelErrorDetails {
  readonly statusCode?: number | null;
  readonly manageUrl?: string | null;
  readonly retryAfterMs?: number | null;
  readonly isRetryable?: boolean;
}

export class WebFunnelError extends NuxieError {
  readonly statusCode: number | null;
  readonly manageUrl: string | null;
  readonly retryAfterMs: number | null;
  readonly isRetryable: boolean;

  constructor(code: string, message: string, details: WebFunnelErrorDetails = {}, options?: ErrorOptions) {
    super(code, message, options);
    this.name = 'WebFunnelError';
    this.statusCode = typeof details.statusCode === 'number' && Number.isFinite(details.statusCode) ? details.statusCode : null;
    this.manageUrl = typeof details.manageUrl === 'string' && details.manageUrl.length > 0 ? details.manageUrl : null;
    this.retryAfterMs = typeof details.retryAfterMs === 'number' && Number.isFinite(details.retryAfterMs) ? details.retryAfterMs : null;
    this.isRetryable = Boolean(details.isRetryable);
  }
}

function readWebFunnelUserInfo(error: unknown): Record<string, unknown> | null {
  if (typeof error !== 'object' || error === null || !('userInfo' in error)) return null;
  const userInfo = (error as { userInfo?: unknown }).userInfo;
  if (!userInfo || typeof userInfo !== 'object' || Array.isArray(userInfo)) return null;
  const record = userInfo as Record<string, unknown>;
  return record.isWebFunnelError === true ? record : null;
}

export function asError(error: unknown): NuxieError {
  if (error instanceof WebFunnelError || error instanceof NuxieError) return error;
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'nativeError';
  const message = error instanceof Error ? error.message : 'Nuxie operation failed';
  const info = readWebFunnelUserInfo(error);
  if (info) {
    return new WebFunnelError(
      typeof info.code === 'string' && info.code.length > 0 ? info.code : code,
      typeof info.message === 'string' && info.message.length > 0 ? info.message : message,
      {
        statusCode: typeof info.statusCode === 'number' ? info.statusCode : null,
        manageUrl: typeof info.manageUrl === 'string' ? info.manageUrl : null,
        retryAfterMs: typeof info.retryAfterMs === 'number' ? info.retryAfterMs : null,
        isRetryable: info.isRetryable === true,
      },
      { cause: error },
    );
  }
  return new NuxieError(code, message, { cause: error });
}
