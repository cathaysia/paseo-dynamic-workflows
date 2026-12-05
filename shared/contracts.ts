import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { WorkflowTimelineDataSchema } from "./timeline.ts";
import {
  AgentWorkflowsEventSchema,
  WorkflowCheckpointActionSchema,
  WorkflowRunInputSchema,
  WorkflowRunStatusSchema,
  WorkflowSummariesEventSchema,
} from "./types.ts";

export const runWorkflowRpc = defineRpc({
  name: "workflow.run",
  input: WorkflowRunInputSchema,
  output: WorkflowRunStatusSchema,
});

export const getWorkflowStatusRpc = defineRpc({
  name: "workflow.status",
  input: z.object({
    runId: z.string(),
  }),
  output: WorkflowRunStatusSchema.nullable(),
});

export const getWorkflowSourceRpc = defineRpc({
  name: "workflow.source",
  input: z.object({
    runId: z.string().min(1),
  }),
  output: z.object({
    source: z.string(),
    path: z.string().optional(),
  }).nullable(),
});

export const listWorkflowsRpc = defineRpc({
  name: "workflow.list",
  input: z.object({
    limit: z.number().optional().default(20),
  }),
  output: z.array(WorkflowRunStatusSchema),
});

export const cancelWorkflowRpc = defineRpc({
  name: "workflow.cancel",
  input: z.object({
    runId: z.string(),
  }),
  output: z.object({
    success: z.boolean(),
  }),
});

export const retryAgentRpc = defineRpc({
  name: "workflow.retry-agent",
  input: z.object({
    runId: z.string(),
    agentName: z.string(),
    subagentModel: z.string().optional(),
    agentModels: z.record(z.string(), z.string()).optional(),
  }),
  output: WorkflowRunStatusSchema,
});

export const respondWorkflowRpc = defineRpc({
  name: "workflow.respond",
  input: z.object({
    runId: z.string().min(1),
    checkpointId: z.string().min(1).optional(),
    action: WorkflowCheckpointActionSchema.optional().default("resume"),
    response: z.any().optional(),
    script: z.string().optional(),
    recheck: z.boolean().optional(),
    reason: z.string().optional(),
  }),
  output: WorkflowRunStatusSchema,
});

export const deleteWorkflowRpc = defineRpc({
  name: "workflow.delete",
  input: z.object({
    runId: z.string(),
  }),
  output: z.object({
    success: z.boolean(),
  }),
});

export const watchWorkflowSummariesSub = defineSubscription({
  name: "workflow.summaries",
  input: z.object({}),
  event: WorkflowSummariesEventSchema,
});

export const watchAgentWorkflowsSub = defineSubscription({
  name: "workflow.agent-watch",
  input: z.object({
    agentId: z.string().min(1),
  }),
  event: AgentWorkflowsEventSchema,
});

export const watchWorkflowCardSub = defineSubscription({
  name: "workflow.card-watch",
  input: z.object({
    runId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  event: WorkflowTimelineDataSchema.nullable(),
});
