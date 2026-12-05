import { z } from "zod";
import {
  WorkflowArtifactItemSchema,
  WorkflowCheckpointSchema,
  WorkflowPhaseSchema,
  WorkflowReportItemSchema,
} from "./types.ts";

export const WorkflowTimelineDataSchema = z.object({
  runId: z.string(),
  title: z.string().optional(),
  scriptPath: z.string().optional(),
  status: z.enum(["running", "waiting", "completed", "failed", "cancelled"]),
  currentPhase: z.string().optional(),
  phases: z.array(WorkflowPhaseSchema),
  reports: z.array(WorkflowReportItemSchema),
  cachedStepsCount: z.number(),
  liveStepsCount: z.number(),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  result: z.any().optional(),
  error: z.string().optional(),
  artifacts: z.array(WorkflowArtifactItemSchema).optional(),
  pendingCheckpoint: WorkflowCheckpointSchema.optional(),
  superseded: z.boolean().optional(),
});

export type WorkflowTimelineData = z.infer<typeof WorkflowTimelineDataSchema>;

export function shouldRenderWorkflowTimelineCard(
  data: Pick<WorkflowTimelineData, "superseded">
): boolean {
  return data.superseded !== true;
}
