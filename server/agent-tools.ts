import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { WorkflowSettings } from "../shared/settings";
import type { WorkflowRunStatus } from "../shared/types";
import type { WorkflowCache } from "./engine/cache";
import type { WorkflowRunner } from "./engine/runner";

function summarizeRun(status: WorkflowRunStatus): string {
  const totalSteps = status.cachedStepsCount + status.liveStepsCount;
  const phaseSummary = status.phases
    .map((p, idx) => {
      const workerCount = p.workers?.length ?? 0;
      const gateText = p.gate ? ` | gate(${p.gate.command}): exit ${p.gate.exitCode}` : "";
      return `  ${idx + 1}. ${p.title} [${p.status ?? "completed"}] (${workerCount} worker${workerCount === 1 ? "" : "s"}${gateText})`;
    })
    .join("\n");

  const lines = [
    `Workflow ${status.title ? `"${status.title}" ` : ""}(${status.runId}): ${status.status.toUpperCase()}`,
    `Steps: ${status.liveStepsCount} live, ${status.cachedStepsCount} cached (${totalSteps} total)`,
  ];
  if (phaseSummary) {
    lines.push("Phases:", phaseSummary);
  }
  if (status.artifacts && status.artifacts.length > 0) {
    lines.push(
      `Artifacts: ${status.artifacts.map((a) => a.path ?? a.title).join(", ")}`
    );
  }
  if (status.error) {
    lines.push(`Error: ${status.error}`);
  }
  if (status.result !== undefined) {
    const serialized =
      typeof status.result === "string"
        ? status.result
        : JSON.stringify(status.result, null, 2);
    lines.push(`Result:\n${serialized.slice(0, 6000)}`);
  }
  return lines.join("\n");
}

export function createWorkflowAgentTools(
  runner: WorkflowRunner,
  cache: WorkflowCache,
  getSettings: () => WorkflowSettings
): AgentToolDefinition[] {
  const runWorkflowTool = defineAgentTool({
    name: "run_dynamic_workflow",
    title: "Run Dynamic Workflow",
    description:
      "Execute a TypeScript multi-agent dynamic workflow in Paseo with parallel subagents, SQLite zero-token step caching, deterministic world.run() command gates, and optional Git worktree isolation. Use proactively for long-horizon multi-stage tasks (3+ phases), parallel fan-out across 4+ files/modules, independent author-vs-reviewer verification, or iterative build/test-gated repair loops. Do NOT use for quick questions or small 1-3 file edits.",
    input: z
      .object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe("Short human-readable title shown on the Paseo timeline card."),
        script: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Inline TypeScript workflow body using phase(), agent().ask<T>(), world.run(), files.glob/grep(), report(), artifact.markdown(), and return."
          ),
        path: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Workspace-relative path to a TypeScript workflow file (e.g. .paseo/audit.ts)."),
        maxConcurrency: z
          .number()
          .int()
          .min(1)
          .max(16)
          .optional()
          .describe("Maximum concurrent subagent asks (defaults to plugin setting, usually 4)."),
        subagentModel: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Explicit default provider/model for subagents. Set this whenever the workflow calls agent().ask(), using a confirmed full value such as codex/gpt-6.1-sol. Do not rely on automatic inheritance or pass a bare provider name or bare model ID. Per-agent provider overrides must also use provider/model format."
          ),
      })
      .strict()
      .refine((v) => Boolean(v.script?.trim() || v.path?.trim()), {
        message: "Provide either an inline `script` or a file `path`.",
      }),
    async execute(input, { agent, paseo, signal }) {
      if (signal.aborted) {
        return { isError: true, text: "Workflow launch cancelled before start." };
      }

      const settings = getSettings();
      const maxConcurrency = input.maxConcurrency ?? settings.defaultMaxConcurrency;
      const subagentModel =
        input.subagentModel ||
        (settings.defaultSubagentModel.trim() || undefined);

      let activeRunId: string | null = null;
      const onAbort = () => {
        if (activeRunId) {
          void runner.cancel(activeRunId);
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });

      try {
        const status = await runner.run(
          {
            title: input.title,
            script: input.script,
            path: input.path,
            cwd: agent.cwd,
            workspaceId: agent.workspaceId ?? undefined,
            parentAgentId: agent.id,
            defaultProvider: agent.provider,
            maxConcurrency,
            subagentModel,
          },
          paseo,
          undefined,
          (runId) => {
            activeRunId = runId;
            if (signal.aborted) {
              void runner.cancel(runId);
            }
          }
        );

        return {
          text: summarizeRun(status),
          structuredContent: status,
          isError: status.status === "failed",
        };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  });

  const getStatusTool = defineAgentTool({
    name: "get_dynamic_workflow_status",
    title: "Get Dynamic Workflow Status",
    description:
      "Read the status, phases, workers, gate results, and cache metrics for a specific dynamic workflow runId, or list recent runs if runId is omitted.",
    input: z
      .object({
        runId: z.string().trim().min(1).optional().describe("Workflow run ID to inspect."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum recent runs to list when runId is omitted (default 10)."),
      })
      .strict(),
    execute(input) {
      if (input.runId) {
        const run = cache.getRun(input.runId);
        if (!run) {
          return {
            isError: true,
            text: `Workflow run '${input.runId}' was not found.`,
          };
        }
        return {
          text: summarizeRun(run),
          structuredContent: run,
        };
      }

      const runs = cache.listRuns(input.limit ?? 10);
      if (runs.length === 0) {
        return {
          text: "No dynamic workflow runs recorded yet.",
          structuredContent: { runs: [] },
        };
      }
      const lines = runs.map(
        (r) =>
          `- ${r.runId} [${r.status}] ${r.title ?? r.currentPhase ?? "Workflow"} (${r.cachedStepsCount} cached / ${r.liveStepsCount} live)`
      );
      return {
        text: lines.join("\n"),
        structuredContent: { runs },
      };
    },
  });

  const cancelWorkflowTool = defineAgentTool({
    name: "cancel_dynamic_workflow",
    title: "Cancel Dynamic Workflow",
    description: "Cancel a currently running dynamic workflow by its runId.",
    input: z
      .object({
        runId: z.string().trim().min(1).describe("Workflow run ID to cancel."),
      })
      .strict(),
    async execute({ runId }) {
      const result = await runner.cancel(runId);
      return {
        text: result.success
          ? `Cancelled workflow run '${runId}'.`
          : `Could not cancel workflow run '${runId}'.`,
        structuredContent: result,
      };
    },
  });

  const retryWorkflowAgentTool = defineAgentTool({
    name: "retry_dynamic_workflow_agent",
    title: "Retry Dynamic Workflow Agent",
    description:
      "Invalidate the SQLite step cache for a single workflow subagent (or re-run from the failed stage when agentName is omitted) and replay all other completed steps at 0 tokens.",
    input: z
      .object({
        runId: z.string().trim().min(1).describe("Workflow run ID to retry."),
        agentName: z
          .string()
          .trim()
          .optional()
          .describe("Specific subagent name whose cache should be invalidated before re-running."),
      })
      .strict(),
    async execute({ runId, agentName }, { paseo, signal }) {
      if (signal.aborted) {
        return { isError: true, text: "Retry cancelled before start." };
      }
      const status = await runner.retryAgent(runId, agentName ?? "", paseo);
      return {
        text: summarizeRun(status),
        structuredContent: status,
        isError: status.status === "failed",
      };
    },
  });

  return [
    runWorkflowTool,
    getStatusTool,
    cancelWorkflowTool,
    retryWorkflowAgentTool,
  ];
}
