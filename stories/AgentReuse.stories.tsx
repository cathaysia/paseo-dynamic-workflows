import type { Meta, StoryObj } from "@storybook/react";
import { paseoDarkTheme, paseoLightTheme } from "../.storybook/preview";
import { StageView } from "../client/components";
import type { WorkflowPhase } from "../shared/types";

const meta: Meta<typeof StageView> = {
  title: "Workspace/AgentReuse",
  component: StageView,
};

export default meta;
type Story = StoryObj<typeof StageView>;

// The same agent name appearing in several stages means the stages share one
// live session: planner is reused by "Revise", reviewer by "Fix & Re-review".
const phases: WorkflowPhase[] = [
  {
    title: "Plan",
    timestamp: Date.now() - 90_000,
    status: "completed",
    workers: [
      {
        id: "planner",
        name: "planner",
        model: "claude-sonnet",
        status: "completed",
        duration: "4.1s",
        outputSnippet: "Split the migration into 3 independent modules",
      },
    ],
  },
  {
    title: "Implement",
    timestamp: Date.now() - 60_000,
    status: "completed",
    workers: [
      {
        id: "worker-a",
        name: "worker-a",
        model: "codex/gpt-5.4",
        status: "completed",
        duration: "9.8s",
        dependsOn: ["planner"],
      },
      {
        id: "worker-b",
        name: "worker-b",
        model: "codex/gpt-5.4",
        status: "cached",
        duration: "0t (cached)",
        dependsOn: ["planner"],
      },
    ],
  },
  {
    title: "Review",
    timestamp: Date.now() - 40_000,
    status: "completed",
    workers: [
      {
        id: "reviewer",
        name: "reviewer",
        model: "claude-sonnet",
        status: "completed",
        duration: "6.2s",
        outputSnippet: "2 issues found in worker-a output",
      },
    ],
  },
  {
    title: "Revise",
    timestamp: Date.now() - 25_000,
    status: "running",
    workers: [
      {
        id: "planner",
        name: "planner",
        model: "claude-sonnet",
        status: "running",
        duration: "2.0s",
        dependsOn: ["reviewer"],
        outputSnippet: "Adjusting plan based on review findings",
      },
      {
        id: "worker-a",
        name: "worker-a",
        model: "codex/gpt-5.4",
        status: "pending",
        dependsOn: ["reviewer"],
      },
    ],
  },
  {
    title: "Fix & Re-review",
    timestamp: Date.now() - 5_000,
    status: "pending",
    workers: [
      {
        id: "reviewer",
        name: "reviewer",
        model: "claude-sonnet",
        status: "pending",
      },
    ],
  },
];

const base = {
  phases,
  runStatus: "running",
  currentPhase: "Revise",
  resetKey: "agent-reuse",
} as const;

export const LanesDark: Story = {
  args: { ...base, theme: paseoDarkTheme, mode: "lanes" },
};

export const LanesLight: Story = {
  args: { ...base, theme: paseoLightTheme, mode: "lanes" },
};

export const ListDark: Story = {
  args: { ...base, theme: paseoDarkTheme, mode: "list", defaultExpandAll: true },
};

export const NoReuse: Story = {
  args: {
    ...base,
    theme: paseoDarkTheme,
    mode: "lanes",
    phases: phases.slice(0, 3).map((p, i) => ({
      ...p,
      workers: p.workers?.map((w) => ({ ...w, id: `${w.id}-${i}`, name: `${w.name}-${i}` })),
    })),
  },
};
