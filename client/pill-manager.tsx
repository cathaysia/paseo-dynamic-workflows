import type {
  PluginButtonContentProps,
  PluginButtonIcon,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
import { watchWorkflowSummariesSub } from "../shared/contracts";
import {
  formatWorkflowPillLabel,
  formatWorkflowPillTitle,
} from "../shared/pill-summary";
import type { AgentWorkflowSummary } from "../shared/types";
import { FailedPillIcon, RunningPillIcon } from "./status-ring";
import {
  WorkflowPopover,
  clearCachedAgentWorkflows,
} from "./workflow-popover";

function resolvePillIcon(summary: AgentWorkflowSummary): PluginButtonIcon {
  if (summary.runningRuns > 0) return RunningPillIcon;
  if (summary.latestRunStatus === "failed") return FailedPillIcon;
  return "Workflow";
}

function createWorkflowPopoverContent(
  client: PluginClientContext,
  panelId: string
): ComponentType<PluginButtonContentProps> {
  return function DynamicWorkflowPillPopover(props: PluginButtonContentProps) {
    if (props.context !== "agent") return null;
    const { agentId, workspaceId, theme, layout, close } = props;
    return (
      <WorkflowPopover
        agentId={agentId}
        workspaceId={workspaceId}
        theme={theme}
        compact={layout.compact}
        onClose={close}
        onPinPanel={() =>
          client.openPanel(panelId, {
            workspaceId,
            agentId,
            location: "explorer",
          })
        }
      />
    );
  };
}

export function attachWorkflowComposerPills(
  client: PluginClientContext,
  panelId: string
): () => void {
  const registrations = new Map<
    string,
    { workspaceId: string; registration: PluginButtonRegistration }
  >();
  const PopoverContent = createWorkflowPopoverContent(client, panelId);

  const stop = client.subscribe(watchWorkflowSummariesSub, {}, ({ agents }) => {
    const seen = new Set<string>();

    for (const summary of agents) {
      if (summary.totalRuns <= 0) continue;
      seen.add(summary.agentId);

      const label = formatWorkflowPillLabel(summary);
      const title = formatWorkflowPillTitle(summary);
      const icon = resolvePillIcon(summary);

      const existing = registrations.get(summary.agentId);
      if (existing && existing.workspaceId === summary.workspaceId) {
        existing.registration.update({
          title,
          label,
          icon,
          visible: true,
        });
        continue;
      }

      if (existing) {
        existing.registration.remove();
        registrations.delete(summary.agentId);
      }

      const registration = client.addComposerPill({
        id: `dynamic-workflows-${summary.agentId}`,
        workspaceId: summary.workspaceId,
        agentId: summary.agentId,
        button: {
          title,
          label,
          icon,
          visible: true,
          behavior: {
            kind: "popover",
            Content: PopoverContent,
          },
        },
      });

      registrations.set(summary.agentId, {
        workspaceId: summary.workspaceId,
        registration,
      });
    }

    for (const [agentId, entry] of registrations) {
      if (!seen.has(agentId)) {
        entry.registration.remove();
        registrations.delete(agentId);
      }
    }
  });

  return () => {
    stop();
    clearCachedAgentWorkflows();
    for (const entry of registrations.values()) {
      entry.registration.remove();
    }
    registrations.clear();
  };
}
