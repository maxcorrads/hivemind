import { z } from 'zod';

const title = z.string().trim().min(1).max(240);
export const jobReferenceSchema = z.union([
  z.object({ id: z.string().uuid() }).strict(),
  z.object({ title, originMessageId: z.string().uuid().optional() }).strict(),
]);
export type JobView = {
  id: string; projectId: string; brainId: string; originMessageId: string | null;
  title: string; state: 'active' | 'done' | 'cancelled'; revision: number;
  createdAt: number; updatedAt: number;
  counts: { total: number; completed: number; cancelled: number; active: number };
};
