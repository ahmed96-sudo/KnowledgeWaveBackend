import type { ErrorRequestHandler, RequestHandler } from "express";
import { z } from "zod";
import { ApiError } from "../lib/errors.js";
import { log } from "../lib/log.js";
import { zodToApiError } from "./validate.js";

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new ApiError("notFound", `Route not found: ${req.method} ${req.path}`));
};

/** The JSON every error response carries. */
export const errorBody = (e: ApiError) => ({ error: { code: e.code, message: e.message, details: e.details } });

// Express recognises error handlers by their 4 arguments
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let e: ApiError;
  if (err instanceof ApiError) e = err;
  else if (err instanceof z.ZodError) e = zodToApiError(err);
  else if (err instanceof SyntaxError && "body" in err) e = new ApiError("validation", "Malformed JSON body"); // body-parser
  else if (err?.type === "entity.too.large") e = new ApiError("validation", "Request body too large");
  else {
    // the id in the log line is the X-Request-Id the client saw, so a user report leads straight to the stack trace
    log("error", { id: req.id, method: req.method, path: req.originalUrl?.split("?")[0], message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
    e = new ApiError("internal", "Internal server error");
  }
  res.status(e.status).json(errorBody(e));
};
