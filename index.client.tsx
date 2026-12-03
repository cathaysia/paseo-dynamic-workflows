import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { attachWorkflowComposerPills } from "./client/pill-manager";
import { WorkflowSettingsScreen } from "./client/settings-screen";
import { WorkflowScreen } from "./client/workflow";
import { WorkflowTimelineCard } from "./client/workflow-card";
import {
  WorkflowAgentPanel,
  WorkflowWorkspacePanel,
} from "./client/workflow-panel";
import {
  cancelWorkflowRpc,
  deleteWorkflowRpc,
  retryAgentRpc,
  runWorkflowRpc,
} from "./shared/contracts";
import { WorkflowTimelineDataSchema } from "./shared/timeline";

const WORKFLOWS_SCREEN_ID = "workflows";
const WORKFLOWS_WORKSPACE_PANEL_ID = "workflow-inspector";
const WORKFLOWS_AGENT_PANEL_ID = "workflow-agent-inspector";
const WORKFLOWS_SETTINGS_ID = "workflow-settings";

function WorkflowsSidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Workflow"
      label="Dynamic Workflows"
      active={currentScreen?.screenId === WORKFLOWS_SCREEN_ID}
      onPress={() => openScreen({ screenId: WORKFLOWS_SCREEN_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const openSettings = () => client.openSettings(WORKFLOWS_SETTINGS_ID);
  const ScreenComponent = (props: PluginScreenProps) => (
    <WorkflowScreen {...props} onOpenSettings={openSettings} />
  );

  const cleanups = [
    client.addTimelineRenderer({
      kind: "workflow-card",
      version: 1,
      schema: WorkflowTimelineDataSchema,
      Component: WorkflowTimelineCard,
    }),

    client.addWorkspacePanel({
      id: WORKFLOWS_WORKSPACE_PANEL_ID,
      title: "Workflows",
      icon: "Workflow",
      locations: ["workspace", "explorer"],
      Component: WorkflowWorkspacePanel,
    }),

    client.addAgentPanel({
      id: WORKFLOWS_AGENT_PANEL_ID,
      title: "Workflows",
      icon: "Workflow",
      locations: ["explorer", "workspace"],
      Component: WorkflowAgentPanel,
    }),

    client.addScreen({
      id: WORKFLOWS_SCREEN_ID,
      title: "Dynamic Workflows",
      Component: ScreenComponent,
    }),

    client.addSidebarHeaderItem({
      id: "workflows-nav",
      title: "Dynamic Workflows",
      Component: WorkflowsSidebarItem,
    }),

    client.addSettingsScreen({
      id: WORKFLOWS_SETTINGS_ID,
      title: "Dynamic Workflows",
      icon: "Workflow",
      Component: WorkflowSettingsScreen,
    }),

    client.addCommandCenterItem({
      id: "open-workflows-screen",
      title: "Dynamic Workflows: open overview",
      icon: "Workflow",
      keywords: ["workflow", "orchestration", "subagent", "dag", "pipeline"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: WORKFLOWS_SCREEN_ID });
      },
    }),

    client.addCommandCenterItem({
      id: "open-workflows-panel",
      title: "Dynamic Workflows: open workspace panel",
      icon: "Workflow",
      keywords: ["workflow", "inspector", "subagent", "topology"],
      context: "workspace",
      onSelect({ openPanel }) {
        openPanel(WORKFLOWS_WORKSPACE_PANEL_ID);
      },
    }),

    client.addSlashCommand({
      name: "workflow",
      description:
        "Launch a dynamic workflow script or open the Workflows panel",
      argumentHint: "<script-path>",
      context: "agent",
      onSubmit: async ({ args, agent, workspace, rpc, openPanel }) => {
        const scriptPath = args.trim();
        if (!scriptPath) {
          openPanel(WORKFLOWS_AGENT_PANEL_ID);
          return;
        }

        await rpc(runWorkflowRpc, {
          path: scriptPath,
          cwd: workspace.directory,
          workspaceId: workspace.id,
          parentAgentId: agent.id,
          defaultProvider: agent.provider,
        });
      },
    }),

    client.addSlashCommand({
      name: "workflow-cancel",
      description: "Cancel a running workflow execution",
      argumentHint: "<runId>",
      context: "agent",
      onSubmit: async ({ args, rpc }) => {
        const runId = args.trim();
        if (!runId) return;
        await rpc(cancelWorkflowRpc, { runId });
      },
    }),

    client.addSlashCommand({
      name: "workflow-retry",
      description: "Invalidate cache and retry a specific agent (or whole run)",
      argumentHint: "<runId> [agentName]",
      context: "agent",
      onSubmit: async ({ args, rpc }) => {
        const parts = args.trim().split(/\s+/).filter(Boolean);
        if (parts.length < 1) return;
        await rpc(retryAgentRpc, {
          runId: parts[0],
          agentName: parts[1] ?? "",
        });
      },
    }),

    client.addSlashCommand({
      name: "workflow-delete",
      description: "Delete a workflow run and its step cache",
      argumentHint: "<runId>",
      context: "agent",
      onSubmit: async ({ args, rpc }) => {
        const runId = args.trim();
        if (!runId) return;
        await rpc(deleteWorkflowRpc, { runId });
      },
    }),

    attachWorkflowComposerPills(client, WORKFLOWS_AGENT_PANEL_ID),
  ];

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
