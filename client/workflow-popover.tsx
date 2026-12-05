import type { PluginTheme } from "@getpaseo/plugin";
import { WorkflowSourceButton } from "./workflow-source";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  cancelWorkflowRpc,
  deleteWorkflowRpc,
  respondWorkflowRpc,
  retryAgentRpc,
  watchAgentWorkflowsSub,
} from "../shared/contracts";
import { resolveWorkflowDisplayTitle } from "../shared/pill-summary";
import type { WorkflowRunStatus } from "../shared/types";
import {
  ActionButton,
  CachePill,
  CheckpointBanner,
  MetaChip,
  StageView,
  StageViewToggle,
  StatusPill,
  formatElapsed,
  resolvePhaseStatus,
  type StageViewMode,
} from "./components";
import { StatusRing } from "./status-ring";
import {
  monoFontFamily,
  raisedRing,
  resolveRunningRingColor,
  resolveTheme,
  statusColor,
  statusTextColor,
  statusTint,
  tabularNums,
  withAlpha,
  type SemanticStatus,
} from "./theme";

const agentRunsCache = new Map<string, WorkflowRunStatus[]>();

export function getCachedAgentWorkflows(
  agentId: string
): WorkflowRunStatus[] | null {
  return agentRunsCache.get(agentId) ?? null;
}

export function setCachedAgentWorkflows(
  agentId: string,
  runs: WorkflowRunStatus[]
): void {
  agentRunsCache.set(agentId, runs);
}

export function clearCachedAgentWorkflows(): void {
  agentRunsCache.clear();
}

export interface WorkflowPopoverProps {
  agentId: string;
  workspaceId: string;
  theme: PluginTheme;
  compact: boolean;
  onClose: () => void;
  onPinPanel: () => void;
}

interface PopoverWorkflowCardProps {
  run: WorkflowRunStatus;
  theme: PluginTheme;
  compact: boolean;
  expanded: boolean;
  onToggle: () => void;
}

function PopoverWorkflowCard({
  run,
  theme,
  compact,
  expanded,
  onToggle,
}: PopoverWorkflowCardProps) {
  const c = theme.colors;
  const toast = useToast();
  const cancelWorkflow = useRpc(cancelWorkflowRpc);
  const retryAgent = useRpc(retryAgentRpc);
  const respondWorkflow = useRpc(respondWorkflowRpc);
  const deleteWorkflow = useRpc(deleteWorkflowRpc);

  const [busyAction, setBusyAction] = useState<
    "cancel" | "delete" | "retry" | "checkpoint" | null
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<StageViewMode>(
    compact ? "list" : "lanes"
  );

  const runStatus = run.status as SemanticStatus;
  const isRunning = run.status === "running";
  const isWaiting = run.status === "waiting";
  const isActive = isRunning || isWaiting;
  const isFailed = run.status === "failed";
  const runningColor = resolveRunningRingColor(theme);
  const accentColor = isRunning
    ? runningColor
    : statusTextColor(c, runStatus);

  const phases = run.phases ?? [];
  const completedStages = useMemo(
    () =>
      phases.filter((phase, idx) => {
        const st = resolvePhaseStatus(
          phase,
          idx,
          phases.length,
          run.status,
          run.currentPhase
        );
        return st === "completed";
      }).length,
    [phases, run.status, run.currentPhase]
  );

  const progressPct = useMemo(() => {
    if (run.status === "completed") return 100;
    if (phases.length === 0) return isActive ? 15 : 0;
    const raw = Math.round((completedStages / phases.length) * 100);
    return isActive ? Math.max(12, raw) : raw;
  }, [run.status, isActive, phases.length, completedStages]);

  const elapsed = formatElapsed(run.startedAt, run.completedAt);
  const hasFailedGate = phases.some((p) => p.gate?.status === "failed");
  const displayTitle = resolveWorkflowDisplayTitle(run);
  const showRunIdChip = displayTitle !== run.runId;

  const handleCancel = useCallback(async () => {
    if (busyAction === "cancel") return;
    setActionError(null);
    setBusyAction("cancel");
    try {
      await cancelWorkflow({ runId: run.runId });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction((prev) => (prev === "cancel" ? null : prev));
    }
  }, [busyAction, cancelWorkflow, run.runId]);

  const handleRetryAgent = useCallback(
    async (agentName: string) => {
      if (busyAction !== null) return;
      setActionError(null);
      setBusyAction("retry");
      try {
        await retryAgent({ runId: run.runId, agentName });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction((prev) => (prev === "retry" ? null : prev));
      }
    },
    [busyAction, retryAgent, run.runId]
  );

  const handleDelete = useCallback(async () => {
    if (busyAction !== null) return;
    setActionError(null);
    setBusyAction("delete");
    try {
      await deleteWorkflow({ runId: run.runId });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction((prev) => (prev === "delete" ? null : prev));
    }
  }, [busyAction, deleteWorkflow, run.runId]);

  const handleRespondCheckpoint = useCallback(
    async (action: "resume" | "abort") => {
      if (busyAction !== null || !run.pendingCheckpoint) return;
      setActionError(null);
      setBusyAction("checkpoint");
      try {
        await respondWorkflow({
          runId: run.runId,
          checkpointId: run.pendingCheckpoint.id,
          action,
          response:
            action === "resume"
              ? { approved: true, action: "approve" }
              : undefined,
          reason:
            action === "abort" ? "Aborted from workflow popover" : undefined,
        });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction((prev) => (prev === "checkpoint" ? null : prev));
      }
    },
    [busyAction, respondWorkflow, run.pendingCheckpoint, run.runId]
  );

  const subtitle = [
    run.currentPhase ?? "Dynamic Workflow",
    phases.length > 0 ? `${completedStages}/${phases.length} stages` : "",
    elapsed,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View
      style={[
        {
          borderRadius: 10,
          backgroundColor: c.surface1,
          overflow: "hidden",
          maxWidth: "100%",
        },
        isFailed
          ? { borderWidth: 1, borderColor: withAlpha(c.statusDanger, 0.45) }
          : isWaiting
            ? { borderWidth: 1, borderColor: withAlpha(c.statusWarning, 0.45) }
            : raisedRing(c),
      ]}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 11,
          paddingVertical: 10,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={onToggle}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 9,
            flex: 1,
            minWidth: 160,
          }}
        >
          <View
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: statusTint(
                isRunning ? runningColor : statusColor(c, runStatus),
                c
              ),
              borderWidth: 1,
              borderColor: withAlpha(
                isRunning ? runningColor : statusColor(c, runStatus),
                0.28
              ),
            }}
          >
            {isRunning ? (
              <StatusRing
                color={runningColor}
                ringSize={12}
                frameSize={16}
                accessibilityLabel={`Running workflow: ${displayTitle}`}
              />
            ) : (
              <Icon
                name={isFailed ? "Wrench" : "Workflow"}
                size={14}
                color={accentColor}
              />
            )}
          </View>

          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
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
                  fontSize: 13,
                  lineHeight: 17,
                  fontWeight: "600",
                  color: c.foreground,
                  fontFamily: showRunIdChip ? undefined : monoFontFamily,
                  flexShrink: 1,
                }}
              >
                {displayTitle}
              </Text>
              {showRunIdChip ? (
                <MetaChip theme={theme} label={run.runId} />
              ) : null}
            </View>

            <Text
              numberOfLines={1}
              style={[
                tabularNums,
                {
                  fontSize: 11.5,
                  lineHeight: 15,
                  color: isFailed ? c.statusDanger : c.foregroundMuted,
                },
              ]}
            >
              {subtitle}
            </Text>
          </View>
        </Pressable>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          <CachePill
            theme={theme}
            cachedCount={run.cachedStepsCount}
            compact
          />
          <StatusPill theme={theme} status={runStatus} />
          {expanded ? (
            <StageViewToggle
              theme={theme}
              mode={viewMode}
              onChange={setViewMode}
            />
          ) : null}
          <WorkflowSourceButton
            key={run.runId}
            runId={run.runId}
            theme={theme}
            compact={compact}
          />
          {isActive ? (
            <ActionButton
              theme={theme}
              title={busyAction === "cancel" ? "Stopping…" : "Stop"}
              icon="Square"
              variant="danger"
              compact={compact}
              disabled={busyAction === "cancel"}
              onPress={() => void handleCancel()}
            />
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              expanded ? "Collapse workflow" : "Expand workflow"
            }
            onPress={onToggle}
            style={{
              width: 24,
              height: 24,
              borderRadius: 5,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon
              name={expanded ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={c.foregroundMuted}
            />
          </Pressable>
        </View>
      </View>

      <View
        style={{
          height: 2,
          width: "100%",
          backgroundColor: c.border,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            height: 2,
            width: `${progressPct}%`,
            backgroundColor: isFailed
              ? c.statusDanger
              : isWaiting
                ? c.statusWarning
                : run.status === "completed"
                  ? c.statusSuccess
                  : runningColor,
          }}
        />
      </View>

      {expanded ? (
        <View style={{ padding: 11, gap: 10 }}>
          {run.scriptPath ? (
            <Text
              numberOfLines={1}
              style={{
                fontSize: 11,
                lineHeight: 15,
                color: c.foregroundMuted,
                fontFamily: monoFontFamily,
              }}
            >
              {run.scriptPath}
            </Text>
          ) : null}

          <StageView
            mode={viewMode}
            columnWidth={236}
            theme={theme}
            phases={phases}
            runStatus={run.status}
            currentPhase={run.currentPhase}
            resetKey={run.runId}
            compact={compact}
            disabled={busyAction !== null}
            onRetryAgent={(agentName) => void handleRetryAgent(agentName)}
            onRetryRun={
              run.error ? undefined : () => void handleRetryAgent("")
            }
          />

          {isWaiting && run.pendingCheckpoint ? (
            <CheckpointBanner
              theme={theme}
              checkpoint={run.pendingCheckpoint}
              compact={compact}
              disabled={busyAction !== null}
              onApprove={() => void handleRespondCheckpoint("resume")}
              onAbort={() => void handleRespondCheckpoint("abort")}
            />
          ) : null}

          {run.error ? (
            <View
              style={{
                borderRadius: 8,
                padding: 10,
                gap: 8,
                backgroundColor: statusTint(c.statusDanger, c),
                borderWidth: 1,
                borderColor: withAlpha(c.statusDanger, 0.38),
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
                    flex: 1,
                    minWidth: 0,
                  }}
                >
                  <Icon name="TriangleAlert" size={13} color={c.statusDanger} />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      lineHeight: 16,
                      fontWeight: "600",
                      color: c.statusDanger,
                    }}
                  >
                    {hasFailedGate
                      ? "Deterministic gate rejected execution"
                      : "Workflow execution failed"}
                  </Text>
                </View>

                <ActionButton
                  theme={theme}
                  title={busyAction === "retry" ? "Retrying…" : "Retry Run"}
                  icon="RotateCw"
                  variant="primary"
                  compact={compact}
                  disabled={busyAction !== null}
                  onPress={() => void handleRetryAgent("")}
                />
              </View>

              <Text
                selectable
                numberOfLines={10}
                style={{
                  fontSize: 11,
                  lineHeight: 16,
                  color: c.foreground,
                  fontFamily: monoFontFamily,
                }}
              >
                {run.error}
              </Text>
            </View>
          ) : null}

          {run.artifacts && run.artifacts.length > 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: c.foregroundMuted,
                }}
              >
                Artifacts
              </Text>
              {run.artifacts.map((art) => (
                <Pressable
                  key={art.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Copy path for ${art.title}`}
                  onPress={() => {
                    const value = art.path ?? art.title;
                    void copyText(value).then(
                      () => toast.show(`Copied ${art.title}`),
                      () => toast.error("Failed to copy artifact path")
                    );
                  }}
                >
                  <MetaChip
                    theme={theme}
                    icon="FileText"
                    label={
                      art.size ? `${art.title} · ${art.size}` : art.title
                    }
                  />
                </Pressable>
              ))}
            </View>
          ) : null}

          {!isActive ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "flex-end",
                flexWrap: "wrap",
                gap: 6,
                paddingTop: 2,
              }}
            >
              {!run.error ? (
                <ActionButton
                  theme={theme}
                  title={busyAction === "retry" ? "Re-running…" : "Replay Run"}
                  icon="RotateCw"
                  variant="secondary"
                  compact={compact}
                  disabled={busyAction !== null}
                  onPress={() => void handleRetryAgent("")}
                />
              ) : null}
              <ActionButton
                theme={theme}
                title={busyAction === "delete" ? "Deleting…" : "Delete"}
                icon="Trash2"
                variant="ghost"
                compact={compact}
                disabled={busyAction !== null}
                onPress={() => void handleDelete()}
              />
            </View>
          ) : null}

          {actionError ? (
            <Text
              accessibilityRole="alert"
              style={{ fontSize: 12, lineHeight: 16, color: c.statusDanger }}
            >
              {actionError}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function WorkflowPopover({
  agentId,
  theme: rawTheme,
  compact,
  onClose,
  onPinPanel,
}: WorkflowPopoverProps) {
  const theme = useMemo(() => resolveTheme(rawTheme), [rawTheme]);
  const c = theme.colors;
  const runningColor = resolveRunningRingColor(theme);

  const [runs, setRuns] = useState<WorkflowRunStatus[] | null>(() =>
    getCachedAgentWorkflows(agentId)
  );
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setRuns(getCachedAgentWorkflows(agentId));
  }, [agentId]);

  const subInput = useMemo(() => ({ agentId }), [agentId]);
  const subState = useSubscription(watchAgentWorkflowsSub, subInput, (event) => {
    setCachedAgentWorkflows(event.agentId, event.runs);
    setRuns(event.runs);
  });

  const resolvedRuns = runs ?? [];
  const title =
    resolvedRuns.length > 0
      ? `Dynamic Workflows (${resolvedRuns.length})`
      : "Dynamic Workflows";

  const styles = useMemo(
    () => ({
      container: {
        width: compact ? ("100%" as const) : 560,
        gap: 10,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      headerTitleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flex: 1,
        minWidth: 0,
      },
      title: {
        color: c.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      headerActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      headerButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: c.surface2,
      },
      headerButtonText: {
        color: c.foreground,
        fontSize: 11,
      },
      loadingRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 8,
        paddingVertical: 14,
      },
      mutedText: {
        color: c.foregroundMuted,
        fontSize: 12.5,
        lineHeight: 18,
      },
      emptyBox: {
        alignItems: "center" as const,
        gap: 8,
        paddingVertical: 16,
      },
      list: {
        gap: 8,
        paddingBottom: 2,
      },
    }),
    [compact, c]
  );

  const renderBody = () => {
    if (runs === null && subState.status === "connecting") {
      return (
        <View style={styles.loadingRow}>
          <StatusRing color={runningColor} ringSize={12} frameSize={16} />
          <Text style={styles.mutedText}>Loading…</Text>
        </View>
      );
    }

    if (resolvedRuns.length === 0) {
      return (
        <View style={styles.emptyBox}>
          <Text style={styles.mutedText}>
            No dynamic workflows recorded for this session.
          </Text>
          <ActionButton
            theme={theme}
            title="Open Workflows Panel"
            icon="PanelRight"
            variant="secondary"
            compact={compact}
            onPress={() => {
              onPinPanel();
              onClose();
            }}
          />
        </View>
      );
    }

    return (
      <View style={styles.list}>
        {resolvedRuns.map((run, index) => {
          const defaultExpanded =
            run.status === "running" || run.status === "waiting" || index === 0;
          const isExpanded =
            expandedRuns[run.runId] !== undefined
              ? expandedRuns[run.runId]
              : defaultExpanded;

          return (
            <PopoverWorkflowCard
              key={run.runId}
              run={run}
              theme={theme}
              compact={compact}
              expanded={isExpanded}
              onToggle={() =>
                setExpandedRuns((prev) => ({
                  ...prev,
                  [run.runId]: !isExpanded,
                }))
              }
            />
          );
        })}
      </View>
    );
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerTitleRow}>
          <Icon name="Workflow" size={15} color={c.foregroundMuted} />
          <Text style={styles.title} numberOfLines={1}>
            {title}
          </Text>
        </View>

        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Pin workflows panel"
            style={styles.headerButton}
            onPress={() => {
              onPinPanel();
              onClose();
            }}
          >
            <Icon name="PanelRight" size={12} color={c.foreground} />
            <Text style={styles.headerButtonText}>Pin</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close workflows popover"
            style={styles.headerButton}
            onPress={onClose}
          >
            <Icon name="X" size={12} color={c.foreground} />
          </Pressable>
        </View>
      </View>

      {subState.status === "error" ? (
        <Text style={{ color: c.statusDanger, fontSize: 12 }}>
          Failed to connect: {subState.error.message}
        </Text>
      ) : null}

      {renderBody()}
    </View>
  );
}
