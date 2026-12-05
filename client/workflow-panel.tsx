import type { PluginTheme } from "@getpaseo/plugin";
import {
  useRpc,
  useWorkspace,
  type PluginAgentPanelProps,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, copyText } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  cancelWorkflowRpc,
  deleteWorkflowRpc,
  listWorkflowsRpc,
  respondWorkflowRpc,
  retryAgentRpc,
  runWorkflowRpc,
} from "../shared/contracts";
import type { WorkflowRunStatus } from "../shared/types";
import { WorkflowSourceButton } from "./workflow-source";
import {
  ActionButton,
  CachePill,
  CheckpointBanner,
  MetaChip,
  StageView,
  StageViewToggle,
  StatusIcon,
  StatusPill,
  formatElapsed,
  resolvePhaseStatus,
  type StageViewMode,
} from "./components";
import {
  monoFontFamily,
  raisedRing,
  resolveTheme,
  statusColor,
  statusTextColor,
  statusTint,
  tabularNums,
  withAlpha,
  type SemanticStatus,
} from "./theme";

type FilterStatus = "all" | "running" | "completed" | "failed";

export interface WorkflowTopologyViewerProps {
  runs?: WorkflowRunStatus[];
  selectedRunId?: string | null;
  onSelectRun?: (id: string) => void;
  onRefresh?: () => void;
  onOpenSettings?: () => void;
  onLaunchWorkflow?: (input: {
    path: string;
    maxConcurrency: number;
    subagentModel?: string;
  }) => Promise<void> | void;
  onCancelRun?: (runId: string) => Promise<void> | void;
  onRetryAgent?: (runId: string, agentName: string) => Promise<void> | void;
  onRespondCheckpoint?: (
    runId: string,
    checkpointId: string,
    action: "resume" | "abort"
  ) => Promise<void> | void;
  onDeleteRun?: (runId: string) => Promise<void> | void;
  launching?: boolean;
  workspaceLabel?: string;
  theme?: PluginTheme;
  compact?: boolean;
}

const CONCURRENCY_OPTIONS = [2, 4, 6, 8] as const;

function MetricTile({
  theme,
  label,
  value,
  subtext,
  icon,
  ratio,
  tone,
}: {
  theme: PluginTheme;
  label: string;
  value: string;
  subtext: string;
  icon: string;
  ratio?: number;
  tone?: string;
}) {
  const c = theme.colors;
  const barColor = tone ?? c.accent;
  return (
    <View
      style={[
        {
          flexGrow: 1,
          flexBasis: 145,
          minWidth: 135,
          backgroundColor: c.surface1,
          borderRadius: 8,
          padding: 11,
          gap: 6,
        },
        raisedRing(c),
      ]}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            fontSize: 11.5,
            lineHeight: 15,
            fontWeight: "500",
            color: c.foregroundMuted,
          }}
        >
          {label}
        </Text>
        <Icon name={icon} size={13} color={tone ?? c.foregroundMuted} />
      </View>

      <Text
        numberOfLines={1}
        style={[
          tabularNums,
          {
            fontSize: 18,
            lineHeight: 22,
            fontWeight: "600",
            color: tone ?? c.foreground,
          },
        ]}
      >
        {value}
      </Text>

      {ratio !== undefined ? (
        <View
          style={{
            height: 3,
            borderRadius: 2,
            backgroundColor: c.surface2,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              height: 3,
              width: `${Math.max(0, Math.min(100, Math.round(ratio * 100)))}%`,
              backgroundColor: barColor,
            }}
          />
        </View>
      ) : null}

      <Text
        numberOfLines={1}
        style={[
          tabularNums,
          {
            fontSize: 11,
            lineHeight: 15,
            color: c.foregroundMuted,
          },
        ]}
      >
        {subtext}
      </Text>
    </View>
  );
}

export function WorkflowTopologyViewer({
  runs = [],
  selectedRunId: controlledSelectedRunId,
  onSelectRun,
  onRefresh,
  onOpenSettings,
  onLaunchWorkflow,
  onCancelRun,
  onRetryAgent,
  onRespondCheckpoint,
  onDeleteRun,
  launching = false,
  workspaceLabel,
  theme: rawTheme,
  compact = false,
}: WorkflowTopologyViewerProps) {
  const theme = useMemo(() => resolveTheme(rawTheme), [rawTheme]);
  const c = theme.colors;

  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const [filterStatus, setFilterStatus] = useState<FilterStatus>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [scriptPath, setScriptPath] = useState("");
  const [concurrencyIdx, setConcurrencyIdx] = useState(1);
  const [modelOverride, setModelOverride] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<StageViewMode>(
    compact ? "list" : "lanes"
  );

  const maxConcurrency = CONCURRENCY_OPTIONS[concurrencyIdx];

  const counts = useMemo(() => {
    let running = 0;
    let completed = 0;
    let failed = 0;
    for (const r of runs) {
      if (r.status === "running" || r.status === "waiting") running++;
      else if (r.status === "completed") completed++;
      else if (r.status === "failed" || r.status === "cancelled") failed++;
    }
    return { all: runs.length, running, completed, failed };
  }, [runs]);

  const filteredRuns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return runs.filter((run) => {
      if (
        filterStatus === "running" &&
        run.status !== "running" &&
        run.status !== "waiting"
      ) {
        return false;
      }
      if (filterStatus === "completed" && run.status !== "completed") return false;
      if (
        filterStatus === "failed" &&
        run.status !== "failed" &&
        run.status !== "cancelled"
      ) {
        return false;
      }
      if (!q) return true;
      return (
        run.runId.toLowerCase().includes(q) ||
        (run.title ?? "").toLowerCase().includes(q) ||
        (run.currentPhase ?? "").toLowerCase().includes(q)
      );
    });
  }, [runs, filterStatus, searchQuery]);

  const effectiveSelectedId =
    controlledSelectedRunId !== undefined
      ? controlledSelectedRunId
      : internalSelectedId;

  const selectedRun = useMemo(() => {
    if (filteredRuns.length === 0) return runs[0] ?? null;
    if (effectiveSelectedId) {
      const found =
        filteredRuns.find((r) => r.runId === effectiveSelectedId) ??
        runs.find((r) => r.runId === effectiveSelectedId);
      if (found) return found;
    }
    return filteredRuns[0] ?? null;
  }, [filteredRuns, runs, effectiveSelectedId]);

  const selectRun = useCallback(
    (id: string) => {
      setInternalSelectedId(id);
      onSelectRun?.(id);
    },
    [onSelectRun]
  );

  const runAction = useCallback(
    async (key: string, fn?: () => Promise<void> | void) => {
      if (!fn || busyAction) return;
      setBusyAction(key);
      try {
        await fn();
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction]
  );

  const handleLaunch = useCallback(() => {
    const trimmed = scriptPath.trim();
    if (!trimmed || !onLaunchWorkflow) return;
    void runAction("launch", async () => {
      await onLaunchWorkflow({
        path: trimmed,
        maxConcurrency,
        subagentModel: modelOverride.trim() || undefined,
      });
      setScriptPath("");
    });
  }, [scriptPath, onLaunchWorkflow, runAction, maxConcurrency, modelOverride]);

  const selectedMetrics = useMemo(() => {
    if (!selectedRun) return null;
    const phases = selectedRun.phases ?? [];
    const doneStages = phases.filter(
      (p, idx) =>
        resolvePhaseStatus(
          p,
          idx,
          phases.length,
          selectedRun.status,
          selectedRun.currentPhase
        ) === "completed"
    ).length;
    const totalSteps =
      selectedRun.cachedStepsCount + selectedRun.liveStepsCount;
    const cacheRatio =
      totalSteps > 0 ? selectedRun.cachedStepsCount / totalSteps : 0;
    const allWorkers = phases.flatMap((p) => p.workers ?? []);
    const activeWorkers = allWorkers.filter(
      (w) => w.status === "running"
    ).length;
    const worktrees = new Set(
      allWorkers.map((w) => w.worktree).filter(Boolean)
    ).size;
    const gates = phases.map((p) => p.gate).filter((g): g is NonNullable<typeof g> => Boolean(g));
    const latestGate =
      gates.find((g) => g.status === "failed") ??
      gates[gates.length - 1] ??
      null;

    return {
      doneStages,
      totalStages: phases.length,
      cacheRatio,
      activeWorkers,
      totalWorkers: allWorkers.length,
      worktrees,
      gates,
      latestGate,
    };
  }, [selectedRun]);

  const filterTabs: Array<{ id: FilterStatus; label: string; count: number }> = [
    { id: "all", label: "All", count: counts.all },
    { id: "running", label: "Run", count: counts.running },
    { id: "completed", label: "Done", count: counts.completed },
    { id: "failed", label: "Fail", count: counts.failed },
  ];

  const renderRunRow = (run: WorkflowRunStatus, idx: number) => {
    const isSelected = selectedRun?.runId === run.runId;
    const st = run.status as SemanticStatus;
    const fg = statusTextColor(c, st);
    const elapsed = formatElapsed(run.startedAt, run.completedAt);

    return (
      <Pressable
        key={run.runId}
        accessibilityRole="button"
        onPress={() => selectRun(run.runId)}
        style={({ pressed }) => ({
          paddingHorizontal: 11,
          paddingVertical: 10,
          gap: 4,
          backgroundColor: isSelected
            ? c.surface2
            : pressed
              ? c.surface1
              : "transparent",
          borderTopWidth: idx === 0 ? 0 : 1,
          borderTopColor: c.border,
          borderLeftWidth: 2,
          borderLeftColor: isSelected ? c.accent : "transparent",
        })}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              fontSize: 12,
              lineHeight: 16,
              fontWeight: isSelected ? "600" : "500",
              color: c.foreground,
              fontFamily: run.title ? undefined : monoFontFamily,
              flex: 1,
            }}
          >
            {run.title || run.runId}
          </Text>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: 999,
              backgroundColor: statusTint(
                st === "running" ? fg : statusColor(c, st),
                c
              ),
            }}
          >
            <StatusIcon status={st} size={10} color={fg} />
            <Text
              style={{
                fontSize: 10,
                lineHeight: 14,
                fontWeight: "600",
                color: fg,
              }}
            >
              {st === "completed"
                ? "Done"
                : st === "running"
                  ? "Running"
                  : st === "failed"
                    ? "Failed"
                    : "Stopped"}
            </Text>
          </View>
        </View>

        <Text
          numberOfLines={1}
          style={{
            fontSize: 11.5,
            lineHeight: 15,
            color:
              run.status === "failed" ? c.statusDanger : c.foregroundMuted,
          }}
        >
          {run.currentPhase ?? "Dynamic Workflow"}
        </Text>

        <Text
          numberOfLines={1}
          style={[
            tabularNums,
            {
              fontSize: 10.5,
              lineHeight: 14,
              color: c.foregroundMuted,
            },
          ]}
        >
          {[
            `${run.phases.length} stages`,
            run.cachedStepsCount > 0 ? `${run.cachedStepsCount} cached` : "",
            elapsed,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      <View
        style={{
          paddingHorizontal: compact ? 12 : 16,
          paddingTop: compact ? 12 : 14,
          paddingBottom: 12,
          gap: 10,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface0,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              flex: 1,
              minWidth: 0,
            }}
          >
            <View
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: statusTint(c.accent, c),
                borderWidth: 1,
                borderColor: withAlpha(c.accent, 0.28),
              }}
            >
              <Icon
                name="Workflow"
                size={14}
                color={statusTextColor(c, "running")}
              />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 6,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 14.5,
                    lineHeight: 19,
                    fontWeight: "600",
                    color: c.foreground,
                  }}
                >
                  Dynamic Workflows
                </Text>
                {workspaceLabel ? (
                  <MetaChip theme={theme} label={workspaceLabel} />
                ) : null}
              </View>
              <Text
                numberOfLines={1}
                style={[
                  tabularNums,
                  {
                    fontSize: 11.5,
                    lineHeight: 15,
                    color: c.foregroundMuted,
                  },
                ]}
              >
                {counts.running > 0
                  ? `${counts.running} running · ${counts.all} total runs`
                  : `${counts.all} recorded run${counts.all === 1 ? "" : "s"}`}
              </Text>
            </View>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {onRefresh ? (
              <ActionButton
                theme={theme}
                icon="RefreshCw"
                accessibilityLabel="Refresh workflows"
                variant="secondary"
                compact={compact}
                onPress={onRefresh}
              />
            ) : null}
            {onOpenSettings ? (
              <ActionButton
                theme={theme}
                title={compact ? undefined : "Settings"}
                icon="SlidersHorizontal"
                accessibilityLabel="Workflow settings"
                variant="secondary"
                compact={compact}
                onPress={onOpenSettings}
              />
            ) : null}
          </View>
        </View>

        {onLaunchWorkflow ? (
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              alignItems: compact ? "stretch" : "center",
              gap: 8,
            }}
          >
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 7,
                paddingHorizontal: 10,
                minHeight: compact ? 38 : 32,
                borderRadius: 6,
                backgroundColor: c.surface1,
                borderWidth: 1,
                borderColor: c.border,
              }}
            >
              <Icon name="FileCode2" size={13} color={c.foregroundMuted} />
              <TextInput
                value={scriptPath}
                onChangeText={setScriptPath}
                placeholder=".paseo/review-workflow.ts"
                placeholderTextColor={c.foregroundMuted}
                onSubmitEditing={handleLaunch}
                style={{
                  flex: 1,
                  color: c.foreground,
                  fontSize: 12,
                  fontFamily: monoFontFamily,
                  paddingVertical: 4,
                }}
              />
            </View>

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <ActionButton
                theme={theme}
                title={`Max ${maxConcurrency}`}
                icon="Layers"
                variant="secondary"
                compact={compact}
                accessibilityLabel="Cycle max parallel workers"
                onPress={() =>
                  setConcurrencyIdx((i) => (i + 1) % CONCURRENCY_OPTIONS.length)
                }
              />

              {!compact ? (
                <View
                  style={{
                    width: 155,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 8,
                    minHeight: 32,
                    borderRadius: 6,
                    backgroundColor: c.surface1,
                    borderWidth: 1,
                    borderColor: c.border,
                  }}
                >
                  <Icon name="Cpu" size={12} color={c.foregroundMuted} />
                  <TextInput
                    value={modelOverride}
                    onChangeText={setModelOverride}
                    placeholder="Inherit model"
                    placeholderTextColor={c.foregroundMuted}
                    style={{
                      flex: 1,
                      color: c.foreground,
                      fontSize: 11.5,
                      fontFamily: monoFontFamily,
                      paddingVertical: 4,
                    }}
                  />
                </View>
              ) : null}

              <ActionButton
                theme={theme}
                title={launching || busyAction === "launch" ? "Running…" : "Run Workflow"}
                icon="Play"
                variant="primary"
                compact={compact}
                disabled={!scriptPath.trim() || launching || busyAction !== null}
                onPress={handleLaunch}
              />
            </View>
          </View>
        ) : null}
      </View>

      {runs.length === 0 ? (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: 32,
            gap: 10,
          }}
        >
          <View
            style={{
              width: 40,
              height: 40,
              borderRadius: 10,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: c.surface1,
              ...raisedRing(c),
            }}
          >
            <Icon name="Workflow" size={18} color={c.foregroundMuted} />
          </View>
          <Text
            style={{
              fontSize: 14,
              fontWeight: "600",
              color: c.foreground,
            }}
          >
            No workflow runs yet
          </Text>
          <Text
            style={{
              fontSize: 12.5,
              lineHeight: 18,
              color: c.foregroundMuted,
              textAlign: "center",
              maxWidth: 360,
            }}
          >
            Ask an agent to orchestrate a multi-stage task, run `/workflow .paseo/script.ts` in chat, or launch a TypeScript workflow above.
          </Text>
        </View>
      ) : (
        <View
          style={{
            flex: 1,
            flexDirection: compact ? "column" : "row",
            minHeight: 0,
          }}
        >
          <View
            style={{
              width: compact ? "100%" : 272,
              maxHeight: compact ? 210 : undefined,
              borderRightWidth: compact ? 0 : 1,
              borderBottomWidth: compact ? 1 : 0,
              borderColor: c.border,
              backgroundColor: c.surface0,
            }}
          >
            <View style={{ padding: 10, gap: 8, borderBottomWidth: 1, borderBottomColor: c.border }}>
              <View style={{ flexDirection: "row", gap: 4 }}>
                {filterTabs.map((tab) => {
                  const active = filterStatus === tab.id;
                  return (
                    <Pressable
                      key={tab.id}
                      accessibilityRole="tab"
                      onPress={() => setFilterStatus(tab.id)}
                      style={{
                        flex: 1,
                        paddingVertical: 5,
                        paddingHorizontal: 4,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: active ? c.surface2 : "transparent",
                        borderWidth: 1,
                        borderColor: active ? c.border : "transparent",
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          tabularNums,
                          {
                            fontSize: 11,
                            fontWeight: active ? "600" : "500",
                            color: active ? c.foreground : c.foregroundMuted,
                          },
                        ]}
                      >
                        {tab.label} ({tab.count})
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 8,
                  minHeight: 28,
                  borderRadius: 6,
                  backgroundColor: c.surface1,
                  borderWidth: 1,
                  borderColor: c.border,
                }}
              >
                <Icon name="Search" size={12} color={c.foregroundMuted} />
                <TextInput
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder="Filter run ID or phase…"
                  placeholderTextColor={c.foregroundMuted}
                  style={{
                    flex: 1,
                    color: c.foreground,
                    fontSize: 11.5,
                    paddingVertical: 3,
                  }}
                />
              </View>
            </View>

            <ScrollView style={{ flex: 1 }}>
              {filteredRuns.length === 0 ? (
                <Text
                  style={{
                    padding: 16,
                    fontSize: 12,
                    color: c.foregroundMuted,
                    textAlign: "center",
                  }}
                >
                  No matching workflow runs.
                </Text>
              ) : (
                filteredRuns.map(renderRunRow)
              )}
            </ScrollView>
          </View>

          {selectedRun && selectedMetrics ? (
            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={{
                padding: compact ? 12 : 16,
                gap: 14,
              }}
            >
              <View
                style={{
                  flexDirection: compact ? "column" : "row",
                  alignItems: compact ? "stretch" : "center",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 8,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 15,
                        lineHeight: 20,
                        fontWeight: "600",
                        color: c.foreground,
                        fontFamily: selectedRun.title ? undefined : monoFontFamily,
                      }}
                    >
                      {selectedRun.title || selectedRun.runId}
                    </Text>
                    <StatusPill
                      theme={theme}
                      status={selectedRun.status as SemanticStatus}
                    />
                    {selectedRun.title ? (
                      <MetaChip theme={theme} label={selectedRun.runId} />
                    ) : null}
                  </View>

                  <Text
                    numberOfLines={1}
                    style={[
                      tabularNums,
                      {
                        fontSize: 12,
                        lineHeight: 16,
                        color: c.foregroundMuted,
                      },
                    ]}
                  >
                    {[
                      selectedRun.currentPhase ?? "Dynamic Workflow",
                      selectedRun.scriptPath ?? "",
                      formatElapsed(
                        selectedRun.startedAt,
                        selectedRun.completedAt
                      ),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>

                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 6,
                  }}
                >
                  <WorkflowSourceButton
                    key={selectedRun.runId}
                    runId={selectedRun.runId}
                    theme={theme}
                    compact={compact}
                  />
                  {(selectedRun.status === "running" ||
                    selectedRun.status === "waiting") &&
                  onCancelRun ? (
                    <ActionButton
                      theme={theme}
                      title={busyAction === "cancel" ? "Stopping…" : "Stop Run"}
                      icon="Square"
                      variant="danger"
                      compact={compact}
                      disabled={busyAction !== null}
                      onPress={() =>
                        void runAction("cancel", () =>
                          onCancelRun(selectedRun.runId)
                        )
                      }
                    />
                  ) : null}
                  {selectedRun.status !== "running" &&
                  selectedRun.status !== "waiting" &&
                  onRetryAgent ? (
                    <ActionButton
                      theme={theme}
                      title={busyAction === "retry" ? "Retrying…" : "Retry"}
                      icon="RotateCw"
                      variant="secondary"
                      compact={compact}
                      disabled={busyAction !== null}
                      onPress={() =>
                        void runAction("retry", () =>
                          onRetryAgent(selectedRun.runId, "")
                        )
                      }
                    />
                  ) : null}
                  {onDeleteRun ? (
                    <ActionButton
                      theme={theme}
                      icon="Trash2"
                      accessibilityLabel="Delete workflow run"
                      variant="ghost"
                      compact={compact}
                      disabled={busyAction !== null}
                      onPress={() =>
                        void runAction("delete", () =>
                          onDeleteRun(selectedRun.runId)
                        )
                      }
                    />
                  ) : null}
                </View>
              </View>

              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: 8,
                }}
              >
                <MetricTile
                  theme={theme}
                  label="Stages Executed"
                  value={`${selectedMetrics.doneStages} / ${selectedMetrics.totalStages}`}
                  subtext={
                    selectedMetrics.totalStages > 0
                      ? `${Math.round((selectedMetrics.doneStages / selectedMetrics.totalStages) * 100)}% pipeline complete`
                      : "No stages recorded"
                  }
                  icon="GitCommitHorizontal"
                  ratio={
                    selectedMetrics.totalStages > 0
                      ? selectedMetrics.doneStages / selectedMetrics.totalStages
                      : 0
                  }
                />
                <MetricTile
                  theme={theme}
                  label="Cache Efficiency"
                  value={`${selectedRun.cachedStepsCount} steps (${Math.round(selectedMetrics.cacheRatio * 100)}%)`}
                  subtext="0 tokens replayed from SQLite"
                  icon="Zap"
                  ratio={selectedMetrics.cacheRatio}
                  tone={c.statusSuccess}
                />
                <MetricTile
                  theme={theme}
                  label="Subagent Steps"
                  value={
                    selectedMetrics.activeWorkers > 0
                      ? `${selectedMetrics.activeWorkers} live`
                      : `${selectedRun.liveStepsCount} live`
                  }
                  subtext={
                    selectedMetrics.worktrees > 0
                      ? `${selectedMetrics.worktrees} isolated worktree${selectedMetrics.worktrees === 1 ? "" : "s"}`
                      : `${selectedMetrics.totalWorkers} worker call${selectedMetrics.totalWorkers === 1 ? "" : "s"}`
                  }
                  icon="Bot"
                  ratio={
                    selectedMetrics.totalWorkers > 0
                      ? Math.max(
                          0.15,
                          selectedMetrics.activeWorkers /
                            selectedMetrics.totalWorkers
                        )
                      : 0
                  }
                />
                <MetricTile
                  theme={theme}
                  label="Deterministic Gate"
                  value={
                    selectedMetrics.latestGate
                      ? selectedMetrics.latestGate.status === "passed"
                        ? "Passed"
                        : selectedMetrics.latestGate.status === "failed"
                          ? `Exit ${selectedMetrics.latestGate.exitCode}`
                          : "Pending"
                      : "None"
                  }
                  subtext={
                    selectedMetrics.latestGate
                      ? selectedMetrics.latestGate.command
                      : "No shell gate executed"
                  }
                  icon="ShieldCheck"
                  tone={
                    selectedMetrics.latestGate?.status === "failed"
                      ? c.statusDanger
                      : selectedMetrics.latestGate?.status === "passed"
                        ? c.statusSuccess
                        : undefined
                  }
                />
              </View>

              <View style={{ gap: 8 }}>
                <View
                  style={{
                    flexDirection: compact ? "column" : "row",
                    alignItems: compact ? "flex-start" : "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: "600",
                        color: c.foreground,
                      }}
                    >
                      Execution Topology
                    </Text>
                    <CachePill
                      theme={theme}
                      cachedCount={selectedRun.cachedStepsCount}
                      compact
                    />
                    <StageViewToggle
                      theme={theme}
                      mode={viewMode}
                      onChange={setViewMode}
                    />
                  </View>

                  {selectedRun.phases.length > 0 ? (
                    <View
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      {selectedRun.phases.map((p, idx) => {
                        const st = resolvePhaseStatus(
                          p,
                          idx,
                          selectedRun.phases.length,
                          selectedRun.status,
                          selectedRun.currentPhase
                        );
                        const fg = statusTextColor(c, st);
                        return (
                          <View
                            key={`${idx}:${p.title}`}
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 4,
                            }}
                          >
                            {idx > 0 ? (
                              <Icon
                                name="ArrowRight"
                                size={10}
                                color={c.foregroundMuted}
                              />
                            ) : null}
                            <View
                              style={{
                                paddingHorizontal: 6,
                                paddingVertical: 2,
                                borderRadius: 5,
                                backgroundColor:
                                  st === "running"
                                    ? c.accent
                                    : st === "failed"
                                      ? statusTint(c.statusDanger, c)
                                      : c.surface1,
                                borderWidth: 1,
                                borderColor:
                                  st === "running"
                                    ? c.accent
                                    : st === "failed"
                                      ? withAlpha(c.statusDanger, 0.35)
                                      : c.border,
                              }}
                            >
                              <Text
                                numberOfLines={1}
                                style={[
                                  tabularNums,
                                  {
                                    fontSize: 10.5,
                                    fontWeight: "600",
                                    color:
                                      st === "running"
                                        ? c.accentForeground
                                        : fg,
                                    maxWidth: 110,
                                  },
                                ]}
                              >
                                {idx + 1}. {p.title}
                              </Text>
                            </View>
                          </View>
                        );
                      })}
                    </View>
                  ) : null}
                </View>

                <StageView
                  mode={viewMode}
                  columnWidth={264}
                  theme={theme}
                  phases={selectedRun.phases}
                  runStatus={selectedRun.status}
                  currentPhase={selectedRun.currentPhase}
                  resetKey={selectedRun.runId}
                  compact={compact}
                  disabled={busyAction !== null}
                  onRetryAgent={
                    onRetryAgent
                      ? (agentName) =>
                          void runAction(`retry:${agentName}`, () =>
                            onRetryAgent(selectedRun.runId, agentName)
                          )
                      : undefined
                  }
                  onRetryRun={
                    onRetryAgent && !selectedRun.error
                      ? () =>
                          void runAction("retry-run", () =>
                            onRetryAgent(selectedRun.runId, "")
                          )
                      : undefined
                  }
                />
              </View>

              {selectedRun.status === "waiting" &&
              selectedRun.pendingCheckpoint ? (
                <CheckpointBanner
                  theme={theme}
                  checkpoint={selectedRun.pendingCheckpoint}
                  compact={compact}
                  disabled={busyAction !== null}
                  onApprove={
                    onRespondCheckpoint
                      ? () =>
                          void runAction("checkpoint-approve", () =>
                            onRespondCheckpoint(
                              selectedRun.runId,
                              selectedRun.pendingCheckpoint!.id,
                              "resume"
                            )
                          )
                      : undefined
                  }
                  onAbort={
                    onRespondCheckpoint
                      ? () =>
                          void runAction("checkpoint-abort", () =>
                            onRespondCheckpoint(
                              selectedRun.runId,
                              selectedRun.pendingCheckpoint!.id,
                              "abort"
                            )
                          )
                      : undefined
                  }
                />
              ) : null}

              {selectedRun.error ? (
                <View
                  style={{
                    borderRadius: 8,
                    padding: 11,
                    gap: 6,
                    backgroundColor: statusTint(c.statusDanger, c),
                    borderWidth: 1,
                    borderColor: withAlpha(c.statusDanger, 0.4),
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <Icon
                        name="TriangleAlert"
                        size={14}
                        color={c.statusDanger}
                      />
                      <Text
                        style={{
                          fontSize: 12.5,
                          fontWeight: "600",
                          color: c.statusDanger,
                        }}
                      >
                        Run Termination Error
                      </Text>
                    </View>
                    {onRetryAgent ? (
                      <ActionButton
                        theme={theme}
                        title="Retry Run"
                        icon="RotateCw"
                        variant="primary"
                        compact={compact}
                        disabled={busyAction !== null}
                        onPress={() =>
                          void runAction("retry-error", () =>
                            onRetryAgent(selectedRun.runId, "")
                          )
                        }
                      />
                    ) : null}
                  </View>
                  <Text
                    selectable
                    style={{
                      fontSize: 11.5,
                      lineHeight: 17,
                      color: c.foreground,
                      fontFamily: monoFontFamily,
                    }}
                  >
                    {selectedRun.error}
                  </Text>
                </View>
              ) : null}

              {selectedMetrics.latestGate ||
              (selectedRun.artifacts && selectedRun.artifacts.length > 0) ||
              selectedRun.reports.length > 0 ? (
                <View
                  style={{
                    flexDirection: compact ? "column" : "row",
                    gap: 12,
                  }}
                >
                  {selectedMetrics.latestGate ? (
                    <View
                      style={[
                        {
                          flex: 1,
                          minWidth: 0,
                          borderRadius: 8,
                          padding: 12,
                          gap: 8,
                          backgroundColor: c.surface1,
                        },
                        raisedRing(c),
                      ]}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 6,
                          }}
                        >
                          <Icon
                            name="Terminal"
                            size={14}
                            color={
                              selectedMetrics.latestGate.status === "failed"
                                ? c.statusDanger
                                : c.statusSuccess
                            }
                          />
                          <Text
                            style={{
                              fontSize: 12.5,
                              fontWeight: "600",
                              color: c.foreground,
                            }}
                          >
                            Deterministic Gate
                          </Text>
                        </View>
                        <MetaChip
                          theme={theme}
                          label={
                            selectedMetrics.latestGate.status === "pending"
                              ? "pending"
                              : `exit ${selectedMetrics.latestGate.exitCode}`
                          }
                          tone={
                            selectedMetrics.latestGate.status === "passed"
                              ? c.statusSuccess
                              : selectedMetrics.latestGate.status === "failed"
                                ? c.statusDanger
                                : undefined
                          }
                        />
                      </View>

                      <View
                        style={{
                          borderRadius: 6,
                          padding: 9,
                          gap: 6,
                          backgroundColor: c.surface0,
                          borderWidth: 1,
                          borderColor: c.border,
                        }}
                      >
                        <Text
                          selectable
                          style={{
                            fontSize: 11.5,
                            fontWeight: "600",
                            color: c.foreground,
                            fontFamily: monoFontFamily,
                          }}
                        >
                          $ {selectedMetrics.latestGate.command}
                        </Text>
                        {selectedMetrics.latestGate.output ? (
                          <Text
                            selectable
                            numberOfLines={8}
                            style={{
                              fontSize: 11,
                              lineHeight: 16,
                              color:
                                selectedMetrics.latestGate.status === "failed"
                                  ? c.statusDanger
                                  : c.foregroundMuted,
                              fontFamily: monoFontFamily,
                            }}
                          >
                            {selectedMetrics.latestGate.output}
                          </Text>
                        ) : (
                          <Text
                            style={{
                              fontSize: 11,
                              color: c.foregroundMuted,
                              fontFamily: monoFontFamily,
                            }}
                          >
                            {selectedMetrics.latestGate.status === "pending"
                              ? "Armed and waiting for upstream stages to complete."
                              : "Command exited with no captured stderr/stdout."}
                          </Text>
                        )}
                      </View>
                    </View>
                  ) : null}

                  {(selectedRun.artifacts && selectedRun.artifacts.length > 0) ||
                  selectedRun.reports.length > 0 ? (
                    <View
                      style={[
                        {
                          flex: 1,
                          minWidth: 0,
                          borderRadius: 8,
                          padding: 12,
                          gap: 8,
                          backgroundColor: c.surface1,
                        },
                        raisedRing(c),
                      ]}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 6,
                          }}
                        >
                          <Icon
                            name="FileText"
                            size={14}
                            color={c.foregroundMuted}
                          />
                          <Text
                            style={{
                              fontSize: 12.5,
                              fontWeight: "600",
                              color: c.foreground,
                            }}
                          >
                            Artifacts & Telemetry
                          </Text>
                        </View>
                        <MetaChip
                          theme={theme}
                          label={`${(selectedRun.artifacts?.length ?? 0) + selectedRun.reports.length} items`}
                        />
                      </View>

                      {selectedRun.artifacts?.map((art) => (
                        <View
                          key={art.id}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            paddingHorizontal: 9,
                            paddingVertical: 7,
                            borderRadius: 6,
                            backgroundColor: c.surface0,
                            borderWidth: 1,
                            borderColor: c.border,
                          }}
                        >
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 6,
                              flex: 1,
                              minWidth: 0,
                            }}
                          >
                            <Icon
                              name="FileCode"
                              size={12}
                              color={c.statusSuccess}
                            />
                            <Text
                              numberOfLines={1}
                              style={{
                                fontSize: 11.5,
                                fontWeight: "500",
                                color: c.foreground,
                                fontFamily: monoFontFamily,
                                flexShrink: 1,
                              }}
                            >
                              {art.title}
                            </Text>
                            {art.size ? (
                              <Text
                                style={[
                                  tabularNums,
                                  { fontSize: 10.5, color: c.foregroundMuted },
                                ]}
                              >
                                {art.size}
                              </Text>
                            ) : null}
                          </View>

                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Copy path for ${art.title}`}
                            onPress={() => {
                              const value = art.path ?? art.title;
                              void copyText(value)
                                .then(() => {
                                  setCopiedId(art.id);
                                  setTimeout(() => setCopiedId(null), 1500);
                                })
                                .catch(() => {});
                            }}
                            style={{
                              paddingHorizontal: 6,
                              paddingVertical: 3,
                              borderRadius: 4,
                              backgroundColor: c.surface2,
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 10.5,
                                color:
                                  copiedId === art.id
                                    ? c.statusSuccess
                                    : c.foregroundMuted,
                              }}
                            >
                              {copiedId === art.id ? "Copied" : "Copy"}
                            </Text>
                          </Pressable>
                        </View>
                      ))}

                      {selectedRun.reports.slice(-4).map((rep, rIdx) => (
                        <View
                          key={`${rep.timestamp}-${rIdx}`}
                          style={{
                            paddingHorizontal: 9,
                            paddingVertical: 6,
                            borderRadius: 6,
                            backgroundColor: c.surface0,
                            borderWidth: 1,
                            borderColor: c.border,
                          }}
                        >
                          <Text
                            numberOfLines={2}
                            style={{
                              fontSize: 11,
                              lineHeight: 15,
                              color: c.foregroundMuted,
                              fontFamily: monoFontFamily,
                            }}
                          >
                            {typeof rep.payload === "string"
                              ? rep.payload
                              : JSON.stringify(rep.payload)}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </ScrollView>
          ) : null}
        </View>
      )}
    </View>
  );
}

export function ConnectedWorkflowInspector({
  theme,
  compact,
  workspaceId,
  parentAgentId,
  onOpenSettings,
}: {
  theme: PluginTheme;
  compact: boolean;
  workspaceId?: string;
  parentAgentId?: string;
  onOpenSettings?: () => void;
}) {
  const workspace = useWorkspace(workspaceId ?? "", (snap) => ({
    directory: snap.directory,
    name: snap.title || snap.name,
  }));
  const queryClient = useQueryClient();
  const listWorkflows = useRpc(listWorkflowsRpc);
  const runWorkflow = useRpc(runWorkflowRpc);
  const cancelWorkflow = useRpc(cancelWorkflowRpc);
  const retryAgent = useRpc(retryAgentRpc);
  const respondWorkflow = useRpc(respondWorkflowRpc);
  const deleteWorkflow = useRpc(deleteWorkflowRpc);

  const runsQuery = useQuery({
    queryKey: ["paseo-dynamic-workflows", "runs"],
    queryFn: () => listWorkflows({ limit: 30 }),
    refetchInterval: (query) => {
      const list = query.state.data;
      const hasActive = list?.some(
        (r) => r.status === "running" || r.status === "waiting"
      );
      return hasActive ? 3_000 : 15_000;
    },
  });

  const invalidate = useCallback(
    () =>
      queryClient.invalidateQueries({
        queryKey: ["paseo-dynamic-workflows", "runs"],
      }),
    [queryClient]
  );

  const launchMutation = useMutation({
    mutationFn: async (input: {
      path: string;
      maxConcurrency: number;
      subagentModel?: string;
    }) => {
      await runWorkflow({
        path: input.path,
        cwd: workspace?.directory || ".",
        workspaceId: workspaceId || undefined,
        parentAgentId,
        maxConcurrency: input.maxConcurrency,
        subagentModel: input.subagentModel,
      });
    },
    onSettled: () => void invalidate(),
  });

  const runs = runsQuery.data ?? [];
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const defaultRunId = useMemo(() => {
    if (!parentAgentId) return null;
    const agentRuns = runs.filter((r) => r.parentAgentId === parentAgentId);
    if (agentRuns.length === 0) return null;
    return (
      agentRuns.find((r) => r.status === "waiting")?.runId ??
      agentRuns.find((r) => r.status === "running")?.runId ??
      agentRuns[0].runId
    );
  }, [parentAgentId, runs]);

  return (
    <WorkflowTopologyViewer
      theme={theme}
      compact={compact}
      runs={runs}
      selectedRunId={selectedRunId ?? defaultRunId}
      onSelectRun={setSelectedRunId}
      workspaceLabel={workspace?.name || undefined}
      launching={launchMutation.isPending}
      onRefresh={() => void runsQuery.refetch()}
      onOpenSettings={onOpenSettings}
      onLaunchWorkflow={(input) => launchMutation.mutateAsync(input)}
      onCancelRun={async (runId) => {
        await cancelWorkflow({ runId });
        await invalidate();
      }}
      onRetryAgent={async (runId, agentName) => {
        await retryAgent({ runId, agentName });
        await invalidate();
      }}
      onRespondCheckpoint={async (runId, checkpointId, action) => {
        await respondWorkflow({
          runId,
          checkpointId,
          action,
          response:
            action === "resume"
              ? { approved: true, action: "approve" }
              : undefined,
          reason:
            action === "abort" ? "Aborted from workflow inspector" : undefined,
        });
        await invalidate();
      }}
      onDeleteRun={async (runId) => {
        await deleteWorkflow({ runId });
        await invalidate();
      }}
    />
  );
}

export function WorkflowWorkspacePanel({
  theme,
  layout,
  workspaceId,
}: PluginWorkspacePanelProps) {
  return (
    <ConnectedWorkflowInspector
      theme={theme}
      compact={layout.compact}
      workspaceId={workspaceId}
    />
  );
}

export function WorkflowAgentPanel({
  theme,
  layout,
  workspaceId,
  params,
}: PluginAgentPanelProps) {
  return (
    <ConnectedWorkflowInspector
      theme={theme}
      compact={layout.compact}
      workspaceId={workspaceId}
      parentAgentId={params.agentId}
    />
  );
}
