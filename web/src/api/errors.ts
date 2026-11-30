/**
 * Typed errors for every non-2xx answer from the api.
 *
 * The api sends `{"error": {"code", "message"}}` (ErrorResponse) for every error except
 * FastAPI's 422 validation errors, and some documented statuses (400 on verify, 409, 413)
 * carry no schema in the contract, so the parser accepts anything.
 */

export class ApiError extends Error {
  override readonly name: string = "ApiError";

  constructor(
    readonly status: number,
    /** Stable machine-readable code, e.g. `not_found`, or `http_<status>` when the body has none. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** 401: no valid session. The app treats this as "signed out". */
export class UnauthorizedError extends ApiError {
  override readonly name = "UnauthorizedError";
}

/** The request never got an answer (offline, DNS, CORS, server down). */
export class NetworkError extends Error {
  override readonly name = "NetworkError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const FALLBACK_MESSAGES: Record<number, string> = {
  400: "That request was not accepted.",
  401: "You are signed out.",
  403: "You don't have access to that.",
  404: "That could not be found.",
  409: "That conflicts with the current state. Reload and try again.",
  413: "That file is larger than the upload limit.",
  422: "Some of the details were not valid.",
  429: "Too many requests. Wait a moment and try again.",
  500: "The server had a problem. Try again in a moment.",
  501: "That isn't available yet.",
  503: "The server is unavailable. Try again in a moment.",
};

export function fallbackMessage(status: number): string {
  return FALLBACK_MESSAGES[status] ?? `The request failed (HTTP ${status}).`;
}

/** Map an error status and its (already parsed) body to a typed error. */
export function toApiError(status: number, body: unknown): ApiError {
  let code = `http_${status}`;
  let message = fallbackMessage(status);

  if (isRecord(body)) {
    const error = body.error;
    const detail = body.detail;
    if (isRecord(error)) {
      if (typeof error.code === "string") code = error.code;
      if (typeof error.message === "string" && error.message !== "") message = error.message;
    } else if (Array.isArray(detail)) {
      code = "validation_error";
      const first: unknown = detail[0];
      if (isRecord(first) && typeof first.msg === "string") message = first.msg;
    }
  }

  return status === 401 ? new UnauthorizedError(status, code, message) : new ApiError(status, code, message);
}

/** A short message for showing any thrown value to the user. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError || error instanceof NetworkError) return error.message;
  return "Something went wrong. Try again.";
}
