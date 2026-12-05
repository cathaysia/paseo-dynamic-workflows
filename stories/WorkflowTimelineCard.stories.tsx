import { PluginRpcProvider } from "@getpaseo/plugin/client/host";
import type { Meta, StoryObj } from "@storybook/react";
import { useCallback, useRef, type ComponentProps } from "react";
import { expect, waitFor } from "storybook/test";
import { paseoDarkTheme, paseoLightTheme } from "../.storybook/preview";
import { WorkflowTimelineCard } from "../client/workflow-card";

const meta: Meta<typeof WorkflowTimelineCard> = {
  title: "Timeline/WorkflowTimelineCard",
  component: WorkflowTimelineCard,
};

export default meta;
type Story = StoryObj<typeof WorkflowTimelineCard>;

const runningData = {
  runId: "dwf-fanout-security-scan",
  title: "Fan-Out Security Scan",
  status: "running" as const,
  currentPhase: "Parallel Implementation & Audit",
  startedAt: Date.now() - 72_000,
  cachedStepsCount: 8,
  liveStepsCount: 4,
  reports: [],
  phases: [
    {
      title: "Discovery & Topology Planning",
      timestamp: Date.now() - 65_000,
      status: "completed" as const,
      workers: [
        {
          id: "planner",
          name: "planner-architect",
          model: "claude-3-7-sonnet",
          status: "completed" as const,
          duration: "1.2s",
          outputSnippet:
            "Discovered 12 TypeScript source modules & sliced dependency graph",
        },
      ],
    },
    {
      title: "Parallel Implementation & Audit",
      timestamp: Date.now() - 30_000,
      status: "running" as const,
      workers: [
        {
          id: "worker-crypto",
          name: "auditor-crypto.ts",
          model: "claude-3-7-sonnet",
          status: "completed" as const,
          duration: "1.4s",
          dependsOn: ["planner"],
          outputSnippet: "Key derivation checked (argon2id with salt 32B)",
          worktree: "branch-crypto",
        },
        {
          id: "worker-sql",
          name: "auditor-sql.ts",
          model: "codex/gpt-5.4",
          status: "cached" as const,
          duration: "0t (cached)",
          dependsOn: ["planner"],
          outputSnippet: "Parameterized queries verified in ORM layer",
          worktree: "branch-sql",
        },
        {
          id: "worker-cors",
          name: "auditor-cors.ts",
          model: "codex/gpt-5.4",
          status: "running" as const,
          duration: "3.8s",
          dependsOn: ["planner"],
          outputSnippet: "Auditing wildcard CORS origin fallbacks on /api/*",
          worktree: "branch-cors",
        },
        {
          id: "worker-auth",
          name: "auditor-auth.ts",
          model: "o3-mini",
          status: "cached" as const,
          duration: "0t (cached)",
          dependsOn: ["planner"],
          outputSnippet: "JWT token expiry & refresh invariants verified",
          worktree: "branch-auth",
        },
      ],
    },
    {
      title: "Cross-Review & Consensus",
      timestamp: Date.now() - 15_000,
      status: "running" as const,
      rounds: 2,
      workers: [
        {
          id: "reviewer",
          name: "reviewer-audit",
          model: "o3-mini",
          status: "running" as const,
          duration: "2.1s",
          dependsOn: ["auditor-crypto.ts"],
          outputSnippet: "Validating HMAC key finding against RFC 9110",
        },
        {
          id: "confirmer",
          name: "confirmer-exploit",
          model: "claude-3-7-sonnet",
          status: "completed" as const,
          duration: "0.9s",
          dependsOn: ["auditor-sql.ts"],
          outputSnippet: "No blind SQL injection vector reproduced",
        },
      ],
    },
    {
      title: "Deterministic Gate Verification",
      timestamp: Date.now() - 5_000,
      status: "pending" as const,
      gate: {
        command: "pnpm audit --prod && pnpm test",
        exitCode: 0,
        status: "pending" as const,
      },
      workers: [],
    },
  ],
};

export const Running: Story = {
  args: {
    theme: paseoDarkTheme,
    layout: { compact: false, platform: "web" },
    agentId: "agent-123",
    timestamp: new Date(),
    item: {
      type: "plugin",
      kind: "workflow-card",
      version: 1,
      data: runningData,
    },
  },
};

function PersistedStatusFixture(props: ComponentProps<typeof WorkflowTimelineCard>) {
  const emit = useRef<((event: unknown) => void) | undefined>(undefined);
  const subscribe = useCallback<ComponentProps<typeof PluginRpcProvider>["subscribe"]>(
    (method, input, observer) => {
      if (method === "workflow.card-watch") {
        expect(input).toEqual({ runId: runningData.runId, agentId: "agent-123" });
        emit.current = observer.event;
      }
      const release = () => { emit.current = undefined; };
      return Object.assign(release, {
        ready: Promise.resolve(),
        release: async () => release(),
      });
    },
    []
  );

  return (
    <PluginRpcProvider invoke={async () => null} subscribe={subscribe}>
      <button onClick={() => emit.current?.({
        ...props.item.data,
        status: "failed",
        error: "Daemon client closed",
      })}>Deliver persisted failure</button>
      <button onClick={() => emit.current?.(null)}>Deliver deletion</button>
      <WorkflowTimelineCard {...props} />
    </PluginRpcProvider>
  );
}

export const PersistedStatusAfterDisconnect: Story = {
  args: {
    ...Running.args,
    item: { data: { ...runningData, phases: [] } },
  },
  render: (props) => <PersistedStatusFixture {...props} />,
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByText("Running", { exact: true })).toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: "Deliver persisted failure" }));
    await expect(await canvas.findByText("Failed", { exact: true })).toBeInTheDocument();
    await expect(canvas.getByText("Daemon client closed")).toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: "Deliver deletion" }));
    await waitFor(() => {
      expect(canvas.queryByText(runningData.title)).not.toBeInTheDocument();
    });
  },
};

export const RunningLightMode: Story = {
  args: {
    theme: paseoLightTheme,
    layout: { compact: false, platform: "web" },
    agentId: "agent-123",
    timestamp: new Date(),
    item: {
      type: "plugin",
      kind: "workflow-card",
      version: 1,
      data: runningData,
    },
  },
};

export const RunningCompactMobile: Story = {
  args: {
    theme: paseoDarkTheme,
    layout: { compact: true, platform: "ios" },
    agentId: "agent-123",
    timestamp: new Date(),
    item: {
      type: "plugin",
      kind: "workflow-card",
      version: 1,
      data: runningData,
    },
  },
};

export const CompletedWithHighCache: Story = {
  args: {
    theme: paseoDarkTheme,
    layout: { compact: false, platform: "web" },
    agentId: "agent-123",
    timestamp: new Date(),
    item: {
      type: "plugin",
      kind: "workflow-card",
      version: 1,
      data: {
        runId: "dwf-amend-audit-v2",
        title: "Incremental AST Taint Audit",
        status: "completed",
        currentPhase: "Deterministic Verification",
        startedAt: Date.now() - 62_000,
        completedAt: Date.now() - 12_000,
        cachedStepsCount: 14,
        liveStepsCount: 2,
        reports: [],
        artifacts: [
          {
            id: "art-audit",
            title: "security-audit-report.md",
            kind: "markdown",
            size: "14.2 KB",
          },
        ],
        phases: [
          {
            title: "AST Call-Graph Mapping",
            timestamp: Date.now() - 60_000,
            status: "completed",
            workers: [
              {
                id: "mapper",
                name: "ast-mapper",
                model: "codex/gpt-5.4",
                status: "cached",
                duration: "0t (cached)",
                outputSnippet: "Parsed 48 modules in 12ms from SQLite cache",
              },
            ],
          },
          {
            title: "Static Taint Analysis",
            timestamp: Date.now() - 40_000,
            status: "completed",
            workers: [
              {
                id: "taint-auth",
                name: "taint-auth.ts",
                model: "claude-3-7-sonnet",
                status: "completed",
                duration: "1.1s",
                dependsOn: ["ast-mapper"],
                outputSnippet: "No unescaped query interpolations",
              },
              {
                id: "taint-api",
                name: "taint-api.ts",
                model: "o3-mini",
                status: "cached",
                duration: "0t (cached)",
                dependsOn: ["ast-mapper"],
                outputSnippet: "Input validation schemas strictly typed",
              },
            ],
          },
          {
            title: "Deterministic Verification",
            timestamp: Date.now() - 10_000,
            status: "completed",
            gate: {
              command: "pnpm test",
              exitCode: 0,
              status: "passed",
              output: "All 32 test suites passed (100% assertions green)",
            },
            workers: [],
          },
        ],
      },
    },
  },
};

export const FailedGate: Story = {
  args: {
    theme: paseoDarkTheme,
    layout: { compact: false, platform: "web" },
    agentId: "agent-123",
    timestamp: new Date(),
    item: {
      type: "plugin",
      kind: "workflow-card",
      version: 1,
      data: {
        runId: "dwf-cargo-build-repair",
        title: "Rust Compiler Gate Repair",
        status: "failed",
        currentPhase: "Verify with cargo test",
        startedAt: Date.now() - 95_000,
        completedAt: Date.now() - 10_000,
        cachedStepsCount: 1,
        liveStepsCount: 3,
        error:
          "Deterministic gate rejected after 3 rounds: cargo test exited with code 101 (borrow checker error E0502).",
        reports: [],
        phases: [
          {
            title: "Inspect build errors",
            timestamp: Date.now() - 50_000,
            status: "completed",
            workers: [
              {
                id: "rust-analyzer",
                name: "analyzer-rust",
                model: "claude-3-7-sonnet",
                status: "completed",
                duration: "1.0s",
                outputSnippet:
                  "Captured 3 borrow checker errors in packet_forwarder.rs",
              },
            ],
          },
          {
            title: "Lifetime Fix Coder",
            timestamp: Date.now() - 30_000,
            status: "completed",
            workers: [
              {
                id: "coder",
                name: "coder-lifetime-patch",
                model: "codex/gpt-5.4",
                status: "completed",
                duration: "2.4s",
                dependsOn: ["analyzer-rust"],
                outputSnippet: "Replaced mutable borrow with Arc<RwLock<T>>",
              },
            ],
          },
          {
            title: "Verify with cargo test",
            timestamp: Date.now() - 10_000,
            status: "failed",
            rounds: 3,
            gate: {
              command: "cargo test",
              exitCode: 101,
              status: "failed",
              output:
                "error[E0502]: cannot borrow `conn` as mutable because it is also borrowed as immutable\n  --> crates/core/src/db.rs:84:13\n84 | conn.execute_query(&query)?;",
            },
            workers: [],
          },
        ],
      },
    },
  },
};

export const WaitingForInitiatorCheckpoint: Story = {
  args: {
    theme: paseoDarkTheme,
    layout: { compact: false, platform: "web" },
    agentId: "agent-123",
    timestamp: new Date(),
    item: {
      type: "plugin",
      kind: "workflow-card",
      version: 1,
      data: {
        runId: "dwf-release-pipeline",
        title: "Feature Release & ArgoCD Sync",
        status: "waiting",
        currentPhase: "Initiator Check",
        startedAt: Date.now() - 85_000,
        cachedStepsCount: 0,
        liveStepsCount: 2,
        reports: [],
        pendingCheckpoint: {
          id: "cp-1",
          phase: "Initiator Check",
          title: "Verify before PR & ArgoCD sync",
          prompt:
            "Coding and review passed (0 blocking issues). Inspect the diff and approve to submit PR, wait for CI, auto-merge, and sync ArgoCD.",
          state: { branch: "feat/checkpoint-gate", changedFiles: 4 },
          createdAt: Date.now() - 10_000,
        },
        phases: [
          {
            title: "Coding",
            timestamp: Date.now() - 80_000,
            status: "completed",
            rounds: 2,
            workers: [
              {
                id: "coder",
                name: "coder",
                model: "codex/gpt-5.4",
                status: "completed",
                duration: "42.0s",
                outputSnippet: "Implemented checkpoint API and addressed review feedback",
              },
            ],
          },
          {
            title: "Review",
            timestamp: Date.now() - 35_000,
            status: "completed",
            rounds: 2,
            workers: [
              {
                id: "reviewer",
                name: "reviewer",
                model: "claude-3-7-sonnet",
                status: "completed",
                duration: "21.4s",
                dependsOn: ["coder"],
                outputSnippet: "All edge cases verified; ready for initiator check",
              },
            ],
          },
          {
            title: "Initiator Check",
            timestamp: Date.now() - 10_000,
            status: "waiting",
            workers: [],
          },
        ],
      },
    },
  },
};
