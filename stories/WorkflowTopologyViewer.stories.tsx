import type { Meta, StoryObj } from "@storybook/react";
import { paseoDarkTheme, paseoLightTheme } from "../.storybook/preview";
import { WorkflowTopologyViewer } from "../client/workflow-panel";
import type { WorkflowRunStatus } from "../shared/types";

const meta: Meta<typeof WorkflowTopologyViewer> = {
  title: "Workspace/WorkflowTopologyViewer",
  component: WorkflowTopologyViewer,
};

export default meta;
type Story = StoryObj<typeof WorkflowTopologyViewer>;

const mockRuns: WorkflowRunStatus[] = [
  {
    runId: "dwf-fanout-security-scan",
    title: "Fan-Out Security Scan",
    scriptPath: ".paseo/workflows/security-scan.ts",
    status: "running",
    startedAt: Date.now() - 72_000,
    currentPhase: "Parallel Implementation & Audit",
    phases: [
      {
        title: "Discovery & Topology Planning",
        timestamp: Date.now() - 65_000,
        status: "completed",
        workers: [
          {
            id: "planner",
            name: "planner-architect",
            model: "claude-3-7-sonnet",
            status: "completed",
            duration: "1.2s",
            outputSnippet:
              "Discovered 12 TypeScript source modules & sliced dependency graph",
          },
        ],
      },
      {
        title: "Parallel Implementation & Audit",
        timestamp: Date.now() - 30_000,
        status: "running",
        workers: [
          {
            id: "worker-crypto",
            name: "auditor-crypto.ts",
            model: "claude-3-7-sonnet",
            status: "completed",
            duration: "1.4s",
            dependsOn: ["planner"],
            outputSnippet: "Key derivation checked (argon2id with salt 32B)",
            worktree: "branch-crypto",
          },
          {
            id: "worker-sql",
            name: "auditor-sql.ts",
            model: "codex/gpt-5.4",
            status: "cached",
            duration: "0t (cached)",
            dependsOn: ["planner"],
            outputSnippet: "Parameterized queries verified in ORM layer",
            worktree: "branch-sql",
          },
          {
            id: "worker-cors",
            name: "auditor-cors.ts",
            model: "codex/gpt-5.4",
            status: "running",
            duration: "3.8s",
            dependsOn: ["planner"],
            outputSnippet: "Auditing wildcard CORS origins on /api/*",
            worktree: "branch-cors",
          },
          {
            id: "worker-auth",
            name: "auditor-auth.ts",
            model: "o3-mini",
            status: "cached",
            duration: "0t (cached)",
            dependsOn: ["planner"],
            outputSnippet: "JWT token expiry check verified",
            worktree: "branch-auth",
          },
        ],
      },
      {
        title: "Cross-Review & Consensus",
        timestamp: Date.now() - 15_000,
        status: "running",
        rounds: 2,
        workers: [
          {
            id: "reviewer",
            name: "reviewer-audit",
            model: "o3-mini",
            status: "running",
            duration: "2.1s",
            dependsOn: ["auditor-crypto.ts", "auditor-sql.ts"],
            outputSnippet: "Validating HMAC finding and query sanitization",
          },
          {
            id: "confirmer",
            name: "confirmer-exploit",
            model: "claude-3-7-sonnet",
            status: "completed",
            duration: "0.9s",
            dependsOn: ["auditor-crypto.ts"],
            outputSnippet: "No blind injection vector reproduced in sandbox",
          },
        ],
      },
      {
        title: "Deterministic Validation Gate",
        timestamp: Date.now() - 5_000,
        status: "pending",
        workers: [],
        gate: {
          command: "pnpm audit --prod && pnpm test",
          exitCode: 0,
          status: "pending",
          output:
            "[paseo-gate] Gate trigger armed for completion of auditor-cors.ts...",
        },
      },
    ],
    reports: [
      {
        timestamp: Date.now() - 25_000,
        payload: {
          worker: "auditor-crypto.ts",
          target: "src/jwt.ts",
          finding: "Weak secret entropy in HMAC key",
        },
      },
      {
        timestamp: Date.now() - 8_000,
        payload: {
          cacheEngine: "sqlite",
          hitRatio: "67%",
          tokensSaved: 14200,
        },
      },
    ],
    cachedStepsCount: 8,
    liveStepsCount: 4,
    artifacts: [
      {
        id: "art-audit",
        title: "security-audit-report.md",
        kind: "markdown",
        size: "14.2 KB",
        path: ".paseo/artifacts/dwf-fanout-security-scan-security-audit-report.md",
      },
      {
        id: "art-sarif",
        title: "vulnerabilities.sarif.json",
        kind: "json",
        size: "8.1 KB",
        path: ".paseo/artifacts/dwf-fanout-security-scan-vulnerabilities.sarif.json",
      },
    ],
  },
  {
    runId: "dwf-planner-reviewer-debate",
    title: "Architecture Consensus Loop",
    scriptPath: ".paseo/workflows/arch-debate.ts",
    status: "completed",
    startedAt: Date.now() - 210_000,
    completedAt: Date.now() - 15_000,
    currentPhase: "Gate Approval: Consensus Reached",
    phases: [
      {
        title: "Architecture Proposal by Planner",
        timestamp: Date.now() - 180_000,
        status: "completed",
        workers: [
          {
            id: "architect-planner",
            name: "architect-planner",
            model: "claude-3-7-sonnet",
            status: "completed",
            duration: "3.2s",
            outputSnippet: "Drafted database rollback protocol",
          },
        ],
      },
      {
        title: "Critique & Edge Cases by Reviewer",
        timestamp: Date.now() - 120_000,
        status: "completed",
        workers: [
          {
            id: "system-reviewer",
            name: "system-reviewer",
            model: "o3-mini",
            status: "completed",
            duration: "2.8s",
            dependsOn: ["architect-planner"],
            outputSnippet: "Identified race condition on concurrent write",
          },
        ],
      },
      {
        title: "Consensus Convergence Loop",
        timestamp: Date.now() - 60_000,
        status: "completed",
        rounds: 2,
        workers: [
          {
            id: "planner-amend",
            name: "planner-amend",
            model: "claude-3-7-sonnet",
            status: "cached",
            duration: "0t (cached)",
            dependsOn: ["system-reviewer"],
            outputSnippet:
              "Integrated retry mechanism with exponential backoff",
          },
          {
            id: "reviewer-approve",
            name: "reviewer-approve",
            model: "o3-mini",
            status: "completed",
            duration: "1.9s",
            dependsOn: ["planner-amend"],
            outputSnippet: "Review score 9/10: Consensus reached",
          },
        ],
      },
      {
        title: "Gate Approval: Consensus Reached",
        timestamp: Date.now() - 15_000,
        status: "completed",
        workers: [],
        gate: {
          command: "node ./scripts/check-consensus.js",
          exitCode: 0,
          status: "passed",
          output: "Consensus schema valid. All 12 invariants passed.",
        },
      },
    ],
    reports: [
      {
        timestamp: Date.now() - 110_000,
        payload: { round: 1, reviewerScore: 6, approved: false },
      },
      {
        timestamp: Date.now() - 15_000,
        payload: { round: 2, reviewerScore: 9, approved: true },
      },
    ],
    cachedStepsCount: 16,
    liveStepsCount: 2,
    artifacts: [
      {
        id: "art-spec",
        title: "system-architecture-spec.md",
        kind: "markdown",
        size: "22.6 KB",
      },
    ],
  },
  {
    runId: "dwf-cargo-test-verify",
    title: "Rust Compiler Gate Repair",
    scriptPath: ".paseo/workflows/cargo-repair.ts",
    status: "failed",
    startedAt: Date.now() - 250_000,
    completedAt: Date.now() - 100_000,
    currentPhase: "Deterministic Gate Check",
    phases: [
      {
        title: "Generate Rust FFI Bindings",
        timestamp: Date.now() - 240_000,
        status: "completed",
        workers: [
          {
            id: "bindgen-agent",
            name: "bindgen-agent",
            model: "codex/gpt-5.4",
            status: "completed",
            duration: "2.5s",
            outputSnippet: "FFI bindings generated successfully",
          },
        ],
      },
      {
        title: "Apply Lifetime Annotations",
        timestamp: Date.now() - 180_000,
        status: "completed",
        workers: [
          {
            id: "rust-lifetime-coder",
            name: "rust-lifetime-coder",
            model: "codex/gpt-5.4",
            status: "completed",
            duration: "4.1s",
            dependsOn: ["bindgen-agent"],
            outputSnippet: "Added 'a lifetime to borrow references",
          },
        ],
      },
      {
        title: "Deterministic Gate Check",
        timestamp: Date.now() - 120_000,
        status: "failed",
        rounds: 3,
        workers: [],
        gate: {
          command: "cargo test --workspace",
          exitCode: 101,
          status: "failed",
          output:
            "error[E0502]: cannot borrow `conn` as mutable because it is also borrowed as immutable\n  --> crates/core/src/db.rs:84:13",
        },
      },
    ],
    reports: [
      {
        timestamp: Date.now() - 120_000,
        payload: {
          attempt: 3,
          exitCode: 101,
          error: "E0502: cannot borrow *self as mutable",
        },
      },
    ],
    cachedStepsCount: 2,
    liveStepsCount: 3,
    error:
      "Deterministic gate rejected after 3 rounds: cargo test --workspace exited with code 101: borrow checker error E0502",
  },
];

const noopHandlers = {
  onRefresh: () => console.log("[Story] refresh"),
  onOpenSettings: () => console.log("[Story] open settings"),
  onLaunchWorkflow: async (input: unknown) =>
    console.log("[Story] launch", input),
  onCancelRun: async (id: string) => console.log("[Story] cancel", id),
  onRetryAgent: async (id: string, agent: string) =>
    console.log("[Story] retry", id, agent),
  onDeleteRun: async (id: string) => console.log("[Story] delete", id),
};

export const ActiveParallelWorkflow: Story = {
  args: {
    theme: paseoDarkTheme,
    workspaceLabel: "paseo-core / feat/ts-v5-migration",
    runs: mockRuns,
    selectedRunId: "dwf-fanout-security-scan",
    ...noopHandlers,
  },
};

export const ActiveParallelWorkflowLight: Story = {
  args: {
    theme: paseoLightTheme,
    workspaceLabel: "paseo-core / feat/ts-v5-migration",
    runs: mockRuns,
    selectedRunId: "dwf-fanout-security-scan",
    ...noopHandlers,
  },
};

export const CompletedFullPipeline: Story = {
  args: {
    theme: paseoDarkTheme,
    workspaceLabel: "paseo-core",
    runs: mockRuns,
    selectedRunId: "dwf-planner-reviewer-debate",
    ...noopHandlers,
  },
};

export const FailedGateCheck: Story = {
  args: {
    theme: paseoDarkTheme,
    workspaceLabel: "paseo-core",
    runs: mockRuns,
    selectedRunId: "dwf-cargo-test-verify",
    ...noopHandlers,
  },
};

export const EmptyState: Story = {
  args: {
    theme: paseoDarkTheme,
    workspaceLabel: "paseo-core",
    runs: [],
    selectedRunId: null,
    ...noopHandlers,
  },
};
