import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const TriggerPolicySchema = z.enum(["balanced", "strict", "manual"]);
export type TriggerPolicy = z.infer<typeof TriggerPolicySchema>;

export const WorkflowSettingsSchema = z.object({
  enableAgentTools: z.boolean().default(true),
  injectSystemPrompt: z.boolean().default(true),
  triggerPolicy: TriggerPolicySchema.default("balanced"),
  defaultMaxConcurrency: z.number().int().min(1).max(16).default(4),
  defaultSubagentModel: z.string().default(""),
});

export type WorkflowSettings = z.infer<typeof WorkflowSettingsSchema>;

export const DEFAULT_WORKFLOW_SETTINGS: WorkflowSettings =
  WorkflowSettingsSchema.parse({});

export const workflowSettingsDefinition = defineSettings({
  id: "workflows",
  scope: "host",
  version: 1,
  schema: WorkflowSettingsSchema,
});
