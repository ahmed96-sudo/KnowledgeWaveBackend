import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { logger } from "../src/lib/log.js";
import { errorHandler } from "../src/middleware/error.js";
import { requestLog } from "../src/middleware/request-log.js";

const lines: { level: string; line: string }[] = [];
const original = logger.sink;
beforeEach(() => {
  lines.length = 0;
  logger.sink = (level, line) => void lines.push({ level, line });
});
afterEach(() => {
  logger.sink = original;
});

function app() {
  const a = express();
  a.use(express.json());
  a.use(requestLog);
  a.post("/ok", (req, res) => void res.status(201).json({ got: req.body }));
  a.get("/boom", () => {
    throw new Error("database exploded: secret-detail");
  });
  a.use(errorHandler);
  return a;
}
const parse = (i: number) => JSON.parse(lines[i]!.line) as Record<string, unknown>;

describe("request id and access log", () => {
  it("gives every response an X-Request-Id and logs one JSON line with the same id", async () => {
    const res = await request(app()).post("/ok?token=abc").set("Cookie", "kw_sid=SECRET").send({ password: "hunter2", card: "4242424242424242" });
    const id = res.headers["x-request-id"];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(lines).toHaveLength(1);
    expect(parse(0)).toMatchObject({ level: "info", id, method: "POST", path: "/ok", status: 201, ms: expect.any(Number) });
  });

  it("never logs bodies, cookies, headers or the query string", async () => {
    await request(app()).post("/ok?token=abc").set("Cookie", "kw_sid=SECRET").set("Authorization", "Bearer SECRET").send({ password: "hunter2", card: "4242424242424242" });
    for (const secret of ["hunter2", "4242424242424242", "SECRET", "token=abc", "abc"]) expect(lines[0]!.line).not.toContain(secret);
  });

  it("carries a sane id from a proxy through, and replaces a hostile one", async () => {
    const ok = await request(app()).post("/ok").set("X-Request-Id", "proxy-id-12345").send({});
    expect(ok.headers["x-request-id"]).toBe("proxy-id-12345");
    const bad = await request(app()).post("/ok").set("X-Request-Id", 'x","level":"fake"} {').send({});
    expect(bad.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(lines[1]!.line)).toMatchObject({ level: "info", id: bad.headers["x-request-id"] }); // still one well-formed line
  });

  it("an unexpected error is answered with a plain 500 and logged WITH the request id (and the details only in the log)", async () => {
    const res = await request(app()).get("/boom");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("secret-detail");
    const error = lines.find((l) => l.level === "error");
    expect(error).toBeTruthy();
    expect(JSON.parse(error!.line)).toMatchObject({ id: res.headers["x-request-id"], method: "GET", path: "/boom", message: "database exploded: secret-detail" });
    expect(JSON.parse(lines.find((l) => l.level === "info")!.line)).toMatchObject({ id: res.headers["x-request-id"], status: 500 });
  });
});
