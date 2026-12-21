import type { Request, Response } from "express";
import { withActingAudit as acted } from "../admin/acting-audit.js";
import { idempotent } from "../idempotency/index.js";
import { auth } from "../middleware/auth.js";
import { prisma } from "../lib/prisma.js";
import { leaderboard } from "./leaderboard.js";
import * as service from "./service.js";
import { getUserData } from "./user-data.js";

/** Learner endpoints act on the EFFECTIVE user (the account an admin is acting as, if any). */
const uid = (req: Request) => auth(req).effectiveUser.id;
const body = <T>(req: Request) => req.body as T;

export const learning = async (req: Request, res: Response) => void res.json(await getUserData(prisma, uid(req)));

export const enroll = async (req: Request, res: Response) =>
  void res.json(await acted(req, "Enrolled in courses", undefined, (tx) => service.enroll(uid(req), body<{ slugs: string[] }>(req).slugs, { isAdmin: auth(req).realUser.role === "admin", tx })));

export const completeLesson = async (req: Request, res: Response) =>
  void res.json(await acted(req, "Completed a lesson", undefined, (tx) => service.completeLesson(uid(req), body<{ courseSlug: string }>(req).courseSlug, String(req.params.lessonId), new Date(), tx)));

/** `Idempotency-Key` honoured: watch time is additive, so a retried save must not count twice. */
export const saveProgress = idempotent({}, async (req, tx) => {
  await service.savePosition(uid(req), body(req), new Date(), tx);
  return { status: 204 };
});

export const addNote = idempotent({}, async (req, tx) => ({ status: 201, body: await acted(req, "Added a note", tx, (t) => service.addNote(uid(req), body(req), new Date(), t)) }));

export const deleteNote = async (req: Request, res: Response) => {
  await service.deleteNote(uid(req), String(req.params.id));
  res.status(204).end();
};

export const addToWishlist = async (req: Request, res: Response) => {
  await acted(req, "Changed wishlist", undefined, (tx) => service.addToWishlist(uid(req), String(req.params.slug), tx));
  res.status(204).end();
};

export const removeFromWishlist = async (req: Request, res: Response) => {
  await acted(req, "Changed wishlist", undefined, (tx) => service.removeFromWishlist(uid(req), String(req.params.slug), tx));
  res.status(204).end();
};

export const markRead = async (req: Request, res: Response) => {
  await service.markNotificationsRead(uid(req), body<{ ids?: string[] } | undefined>(req)?.ids);
  res.status(204).end();
};

export const review = async (req: Request, res: Response) =>
  void res.json(await acted(req, "Submitted a review", undefined, (tx) => service.submitReview(uid(req), String(req.params.slug), body(req), new Date(), tx)));
export const profile = async (req: Request, res: Response) => void res.json(await acted(req, "Updated profile", undefined, (tx) => service.updateProfile(uid(req), body(req), tx)));
export const settings = async (req: Request, res: Response) => void res.json(await service.updateSettings(uid(req), body(req)));

export const leaderboardList = async (req: Request, res: Response) => void res.json(await leaderboard(uid(req)));
