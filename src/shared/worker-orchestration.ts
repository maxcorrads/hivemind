import { z } from "zod";
import { jobReferenceSchema } from "./jobs.ts";
import { taskContractSchema } from "./tasks.ts";
import { PERMISSION_PROFILES } from "./permission-profiles.ts";

export const requestWorkerSchema = z.object({
  requestId: z.string().uuid(),
  template: z.string().trim().min(1).max(100),
  contract: taskContractSchema.describe("Contract object, never a string."),
  slug: z.string().trim().min(1).max(100).optional(),
  job: jobReferenceSchema.optional(),
  taskId: z.string().uuid().optional(),
  expectedRevision: z.number().int().positive().safe().optional(),
}).strict().refine(value => (value.taskId === undefined) === (value.expectedRevision === undefined),
  { message: "taskId and expectedRevision must be supplied together" });

export const releaseWorkerSchema = z.object({
  worker: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1).max(700),
}).strict();

/** A brain relaunches its blocked worker with a wider permission profile (docs/worker-templates.md#permissions). */
export const relaunchWorkerSchema = z.object({
  requestId: z.string().uuid(),
  worker: z.string().trim().min(1).max(100),
  permissionProfile: z.enum(PERMISSION_PROFILES),
}).strict();
