import type { Request, Response } from "express";
import { idempotent } from "../idempotency/index.js";
import type { CourseStatus } from "../schemas/course.js";
import type { Draft } from "./draft.js";
import * as service from "./service.js";
import { actorOf } from "./service.js";

const slug = (req: Request) => String(req.params.slug);

export const list = async (req: Request, res: Response) => void res.json(await service.myCourses(actorOf(req)));
export const get = async (req: Request, res: Response) => void res.json(await service.getForEdit(actorOf(req), slug(req)));

/** `Idempotency-Key` honoured: a repeated create must not make a second course (`title-2`). */
export const create = idempotent({}, async (req, tx) => ({ status: 201, body: await service.saveCourse(actorOf(req), req.body as Draft, {}, new Date(), tx) }));
export const update = async (req: Request, res: Response) => void res.json(await service.saveCourse(actorOf(req), req.body as Draft, { slug: slug(req) }));

export const status = async (req: Request, res: Response) => void res.json(await service.setStatus(actorOf(req), slug(req), (req.body as { status: CourseStatus }).status));
export const remove = async (req: Request, res: Response) => {
  await service.deleteCourse(actorOf(req), slug(req));
  res.status(204).end();
};

export const dashboard = async (req: Request, res: Response) => void res.json(await service.dashboard(actorOf(req)));
export const students = async (req: Request, res: Response) => void res.json(await service.students(actorOf(req)));
export const analytics = async (req: Request, res: Response) => void res.json(await service.analytics(actorOf(req), slug(req)));
export const questions = async (req: Request, res: Response) => void res.json(await service.questions(actorOf(req)));
export const answer = async (req: Request, res: Response) =>
  void res.status(201).json(await service.answerQuestion(actorOf(req), String(req.params.threadId), (req.body as { text: string }).text));
export const resolve = async (req: Request, res: Response) => {
  await service.setResolved(actorOf(req), String(req.params.threadId), (req.body as { resolved: boolean }).resolved);
  res.status(204).end();
};
