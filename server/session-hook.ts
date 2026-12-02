import type {
  AgentToolDefinition,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import type { WorkflowSettings } from "../shared/settings";
import {
  WORKFLOW_ENABLED_LABEL,
  WORKFLOW_ROLE_LABEL,
  WORKFLOW_SUBAGENT_ROLE,
  buildWorkflowSystemPrompt,
} from "./prompt.ts";

export type SessionOpenHookInput = Pick<
  PluginSessionOpenRequest,
  | "agentId"
  | "workspaceId"
  | "provider"
  | "cwd"
  | "reason"
  | "purpose"
  | "title"
  | "background"
  | "labels"
  | "metadata"
  | "appendSystemPrompt"
  | "tools"
  | "env"
  | "mcpServers"
  | "wrap"
>;

export function isWorkflowSubagentSession(request: {
  title?: string | null;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
}): boolean {
  if (request.labels?.[WORKFLOW_ROLE_LABEL] === WORKFLOW_SUBAGENT_ROLE) {
    return true;
  }
  const meta = request.metadata?.["paseo-dynamic-workflows"];
  if (meta && typeof meta === "object" && (meta as Record<string, unknown>).isSubagent === true) {
    return true;
  }
  if (typeof request.title === "string" && request.title.startsWith("[WF] ")) {
    return true;
  }
  return false;
}

export function applyWorkflowSessionOpen<T extends SessionOpenHookInput>(
  request: T,
  settings: WorkflowSettings,
  tools: readonly AgentToolDefinition[]
): T | undefined {
  if (request.purpose !== "interactive") {
    return undefined;
  }

  if (request.background) {
    return undefined;
  }

  if (isWorkflowSubagentSession(request)) {
    return undefined;
  }

  if (request.labels?.[WORKFLOW_ENABLED_LABEL] === "false") {
    return undefined;
  }

  const toolsAllowed =
    settings.enableAgentTools &&
    request.labels?.["plugin-tools/enabled"] !== "false" &&
    tools.length > 0;

  const existingToolNames = new Set(request.tools.map((t) => t.name));
  const nextTools = toolsAllowed
    ? [
        ...request.tools,
        ...tools.filter((tool) => !existingToolNames.has(tool.name)),
      ]
    : request.tools;

  const promptBlock =
    settings.injectSystemPrompt && toolsAllowed
      ? buildWorkflowSystemPrompt(settings.triggerPolicy)
      : null;

  const nextAppendPrompt = promptBlock
    ? [...(request.appendSystemPrompt ?? []), promptBlock]
    : request.appendSystemPrompt;

  if (!toolsAllowed && !promptBlock) {
    return undefined;
  }

  return {
    ...request,
    tools: nextTools,
    ...(nextAppendPrompt !== undefined
      ? { appendSystemPrompt: nextAppendPrompt }
      : {}),
  };
}
