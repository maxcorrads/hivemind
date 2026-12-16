import { z } from "zod";

/** Human's one task control: cancel. Pause, resume and the hard stop were removed (#474). */
export const taskControlSchema = z.object({
  requestId: z.string().uuid(),
  expectedRevision: z.number().int().positive().safe(),
  action: z.object({ type: z.literal("cancel"), reason: z.string().trim().min(1).max(700) }).strict(),
}).strict();
export type TaskControlInput = z.infer<typeof taskControlSchema>;
