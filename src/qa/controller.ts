import type { Request, Response } from "express";
import { viewerOf } from "../catalog/visibility.js";
import { idempotent } from "../idempotency/index.js";
import { auth } from "../middleware/auth.js";
import * as service from "./service.js";

const name = (req: Request) => auth(req).effectiveUser.name;
const { slug, lessonId } = { slug: (r: Request) => String(r.params.slug), lessonId: (r: Request) => String(r.params.lessonId) };
const text = (req: Request) => (req.body as { text: string }).text;

export const list = async (req: Request, res: Response) => void res.json(await service.listThreads(viewerOf(req), slug(req), lessonId(req)));
export const ask = idempotent({}, async (req, tx) => ({
  status: 201,
  body: await service.askQuestion(viewerOf(req), name(req), slug(req), lessonId(req), text(req), tx),
}));
export const reply = idempotent({}, async (req, tx) => ({
  status: 201,
  body: await service.reply(viewerOf(req), name(req), auth(req).effectiveUser.role, String(req.params.threadId), text(req), tx),
}));
