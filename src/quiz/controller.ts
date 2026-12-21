import type { Request, Response } from "express";
import { withActingAudit } from "../admin/acting-audit.js";
import { idempotent } from "../idempotency/index.js";
import { auth } from "../middleware/auth.js";
import * as service from "./service.js";

const uid = (req: Request) => auth(req).effectiveUser.id;

export const quiz = async (req: Request, res: Response) => void res.json(await service.getQuiz(uid(req), String(req.params.slug)));
/** `Idempotency-Key` honoured: a retry must not create a second attempt or award XP twice. */
export const attempt = idempotent({}, async (req, tx) => ({
  status: 200,
  body: await withActingAudit(req, "Took a quiz", tx, (t) => service.submitAttempt(uid(req), String(req.params.slug), req.body as { answers: number[]; durationSec: number }, new Date(), t)),
}));
