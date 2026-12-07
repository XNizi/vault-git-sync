/** HTTP error from the GitHub API, classified by status code only. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly retryAfterSec?: number,
  ) {
    super(`GitHub API ${status} on ${method} ${path}`);
    this.name = "ApiError";
  }

  /** Errors that make continuing the current sync pointless (auth, rate limit). */
  get isFatal(): boolean {
    return this.status === 401 || this.status === 403 || this.status === 429;
  }
}

/** Network-level failure (offline, timeout, DNS). */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/** Someone pushed to the branch after our snapshot: the whole sync must restart. */
export class NonFastForwardError extends Error {
  constructor() {
    super("Branch moved during sync (non-fast-forward)");
    this.name = "NonFastForwardError";
  }
}

/** The remote tree was too large for one response; we refuse to guess. */
export class TruncatedTreeError extends Error {
  constructor() {
    super("Remote tree response was truncated by GitHub");
    this.name = "TruncatedTreeError";
  }
}

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntegrityError";
  }
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function isFatalError(e: unknown): boolean {
  return (e instanceof ApiError && e.isFatal) || e instanceof NetworkError;
}
