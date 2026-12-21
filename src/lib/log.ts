import { config } from "../config.js";

/** One JSON object per line on stdout/stderr (what log collectors expect). Silent under NODE_ENV=test; tests swap `sink`. */
export const logger = {
  sink: (level: "info" | "error", line: string): void => {
    if (config.isTest) return;
    (level === "error" ? console.error : console.log)(line);
  },
};

export function log(level: "info" | "error", fields: Record<string, unknown>) {
  logger.sink(level, JSON.stringify({ t: new Date().toISOString(), level, ...fields }));
}

/** For failures that are handled (the request still succeeds) but someone should know about. */
export const logError = (message: string, e: unknown, id?: string) =>
  log("error", { id, message, error: e instanceof Error ? e.message : String(e), stack: e instanceof Error ? e.stack : undefined });
