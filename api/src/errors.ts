import type { ErrorRequestHandler, Response } from "express";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Every error response has the same shape: { error: { code, message } }. */
export function sendError(res: Response, status: number, code: string, message: string) {
  res.status(status).json({ error: { code, message } });
}

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (res.headersSent) {
    // Mid-stream failure (e.g. a ZIP download): the status is already sent, so cut the connection.
    req.log.error({ err }, "error after response started");
    return res.destroy();
  }
  if (err instanceof HttpError) return sendError(res, err.status, err.code, err.message);
  // Errors from body-parser etc. carry a 4xx status.
  const status = typeof err?.status === "number" ? err.status : 500;
  if (status >= 400 && status < 500) return sendError(res, status, "bad_request", err.message);
  req.log.error({ err }, "unhandled error");
  sendError(res, 500, "internal", "Internal server error");
};
