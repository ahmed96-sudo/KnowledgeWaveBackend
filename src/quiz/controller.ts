import type { Request, Response } from "express";
import { auth } from "../middleware/auth.js";
import * as service from "./service.js";

const uid = (req: Request) => auth(req).effectiveUser.id;

export const quiz = async (req: Request, res: Response) => void res.json(await service.getQuiz(uid(req), String(req.params.slug)));
export const attempt = async (req: Request, res: Response) =>
  void res.json(await service.submitAttempt(uid(req), String(req.params.slug), req.body as { answers: number[]; durationSec: number }));
