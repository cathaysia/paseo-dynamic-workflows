import { z } from "zod";

export const WorkflowRunInputSchema = z.object({
  title: z.string().optional(),
  script: z.string().optional(),
  path: z.string().optional(),
  cwd: z.string(),
  workspaceId: z.string().optional(),
  parentAgentId: z.string().optional(),
  defaultProvider: z.string().optional(),
  maxConcurrency: z.number().int().positive().optional(),
  subagentModel: z.string().optional(),
  agentModels: z.record(z.string(), z.string()).optional(),
});

export type WorkflowRunInput = z.infer<typeof WorkflowRunInputSchema>;

export const WorkflowWorkerItemSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  model: z.string().optional(),
  status: z.enum(["pending", "running", "completed", "cached", "failed"]),
  duration: z.string().optional(),
  avatarColor: z.string().optional(),
  tasksCount: z.number().optional(),
  dependsOn: z.array(z.string()).optional(),
  outputSnippet: z.string().optional(),
  worktree: z.string().optional(),
});

export type WorkflowWorkerItem = z.infer<typeof WorkflowWorkerItemSchema>;

export const WorkflowGateSchema = z.object({
  command: z.string(),
  exitCode: z.number(),
  status: z.enum(["pending", "running", "passed", "failed", "interrupted"]),
  output: z.string().optional(),
});

export type WorkflowGate = z.infer<typeof WorkflowGateSchema>;

export const WorkflowPhaseSchema = z.object({
  title: z.string(),
  timestamp: z.number(),
  status: z.enum(["pending", "running", "waiting", "completed", "failed"]).optional(),
  workers: z.array(WorkflowWorkerItemSchema).optional(),
  rounds: z.number().optional(),
  gate: WorkflowGateSchema.optional(),
});

export type WorkflowPhase = z.infer<typeof WorkflowPhaseSchema>;

export const WorkflowCheckpointSchema = z.object({
  id: z.string(),
  phase: z.string().optional(),
  title: z.string().optional(),
  prompt: z.string(),
  state: z.any().optional(),
  createdAt: z.number(),
});

export type WorkflowCheckpoint = z.infer<typeof WorkflowCheckpointSchema>;

export const WorkflowCheckpointActionSchema = z.enum([
  "resume",
  "inject",
  "replace",
  "abort",
]);

export type WorkflowCheckpointAction = z.infer<
  typeof WorkflowCheckpointActionSchema
>;

export const WorkflowArtifactItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.string(),
  size: z.string().optional(),
  path: z.string().optional(),
});

export type WorkflowArtifactItem = z.infer<typeof WorkflowArtifactItemSchema>;

export const WorkflowReportItemSchema = z.object({
  timestamp: z.number(),
  payload: z.any(),
});

export type WorkflowReportItem = z.infer<typeof WorkflowReportItemSchema>;

export const WorkflowRunStatusSchema = z.object({
  runId: z.string(),
  title: z.string().optional(),
  scriptPath: z.string().optional(),
  workspaceId: z.string().optional(),
  parentAgentId: z.string().optional(),
  status: z.enum(["running", "waiting", "completed", "failed", "cancelled"]),
  currentPhase: z.string().optional(),
  phases: z.array(WorkflowPhaseSchema),
  reports: z.array(WorkflowReportItemSchema),
  result: z.any().optional(),
  error: z.string().optional(),
  cachedStepsCount: z.number(),
  liveStepsCount: z.number(),
  startedAt: z.number(),
  completedAt: z.number().optional(),
  artifacts: z.array(WorkflowArtifactItemSchema).optional(),
  pendingCheckpoint: WorkflowCheckpointSchema.optional(),
});

export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;

export const AgentWorkflowSummarySchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  totalRuns: z.number().int().nonnegative(),
  runningRuns: z.number().int().nonnegative(),
  completedRuns: z.number().int().nonnegative(),
  failedRuns: z.number().int().nonnegative(),
  activeRunId: z.string().nullable(),
  activeRunTitle: z.string().nullable(),
  activePhase: z.string().nullable(),
  latestRunStatus: z
    .enum(["running", "waiting", "completed", "failed", "cancelled"])
    .nullable(),
});

export type AgentWorkflowSummary = z.infer<typeof AgentWorkflowSummarySchema>;

export const WorkflowSummariesEventSchema = z.object({
  agents: z.array(AgentWorkflowSummarySchema),
});

export type WorkflowSummariesEvent = z.infer<
  typeof WorkflowSummariesEventSchema
>;

export const AgentWorkflowsEventSchema = z.object({
  agentId: z.string(),
  runs: z.array(WorkflowRunStatusSchema),
});

export type AgentWorkflowsEvent = z.infer<typeof AgentWorkflowsEventSchema>;
