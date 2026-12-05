import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  cancelWorkflowRpc,
  deleteWorkflowRpc,
  respondWorkflowRpc,
  retryAgentRpc,
  watchWorkflowCardSub,
} from "../shared/contracts";
import {
  shouldRenderWorkflowTimelineCard,
  type WorkflowTimelineData,
} from "../shared/timeline";
import { StatusRing } from "./status-ring";
import { WorkflowSourceButton } from "./workflow-source";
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

export interface WorkflowTimelineCardProps {
  item: {
    type?: string;
    kind?: string;
    version?: number;
    data: WorkflowTimelineData;
  };
  theme?: PluginTheme;
  layout?: {
    compact?: boolean;
    platform?: "ios" | "android" | "web";
  };
  agentId?: string;
  timestamp?: Date;
  host?: {
    id: string;
    label: string;
  };
}

export function WorkflowTimelineCard(props: WorkflowTimelineCardProps) {
  if (!shouldRenderWorkflowTimelineCard(props.item.data)) {
    return null;
  }
  if (!props.agentId) return <WorkflowTimelineCardBody {...props} />;
  return (
    <WatchedWorkflowTimelineCard
      key={JSON.stringify([props.host?.id, props.agentId, props.item.data.runId])}
      {...props}
      agentId={props.agentId}
    />
  );
}

function WatchedWorkflowTimelineCard(
  props: WorkflowTimelineCardProps & { agentId: string }
) {
  const { item, agentId } = props;
  const [persisted, setPersisted] = useState<WorkflowTimelineData | null>();
  useSubscription(watchWorkflowCardSub, { runId: item.data.runId, agentId }, setPersisted);
  if (persisted === null) return null;
  return (
    <WorkflowTimelineCardBody
      {...props}
      item={{ ...item, data: persisted ?? item.data }}
    />
  );
}

function WorkflowTimelineCardBody({
  item,
  theme: rawTheme,
  layout,
}: WorkflowTimelineCardProps) {
  const theme = useMemo(() => resolveTheme(rawTheme), [rawTheme]);
  const c = theme.colors;
  const compact = layout?.compact === true;
  const data = item.data;

  const cancelWorkflow = useRpc(cancelWorkflowRpc);
  const retryAgent = useRpc(retryAgentRpc);
  const respondWorkflow = useRpc(respondWorkflowRpc);
  const deleteWorkflow = useRpc(deleteWorkflowRpc);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<StageViewMode>(
    compact ? "list" : "lanes"
  );

  const runStatus = data.status as SemanticStatus;
  const isActive = data.status === "running" || data.status === "waiting";
  const accentSignal = statusTextColor(c, runStatus);

  const phases = data.phases ?? [];
  const completedStages = useMemo(
    () =>
      phases.filter((phase, idx) => {
        const st = resolvePhaseStatus(
          phase,
          idx,
          phases.length,
          data.status,
          data.currentPhase
        );
        return st === "completed";
      }).length,
    [phases, data.status, data.currentPhase]
  );

  const progressPct = useMemo(() => {
    if (data.status === "completed") return 100;
    if (phases.length === 0) return isActive ? 15 : 0;
    const raw = Math.round((completedStages / phases.length) * 100);
    return isActive ? Math.max(12, raw) : raw;
  }, [data.status, isActive, phases.length, completedStages]);

  const elapsed = formatElapsed(data.startedAt, data.completedAt);
  const hasFailedGate = phases.some((p) => p.gate?.status === "failed");

  const handleCancel = useCallback(async () => {
    if (busyAction) return;
    setActionError(null);
    setBusyAction("cancel");
    try {
      await cancelWorkflow({ runId: data.runId });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, cancelWorkflow, data.runId]);

  const handleRetryAgent = useCallback(
    async (agentName: string) => {
      if (busyAction) return;
      setActionError(null);
      setBusyAction(agentName || "retry-run");
      try {
        await retryAgent({ runId: data.runId, agentName });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, retryAgent, data.runId]
  );

  const handleDelete = useCallback(async () => {
    if (busyAction) return;
    setActionError(null);
    setBusyAction("delete");
    try {
      await deleteWorkflow({ runId: data.runId });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, deleteWorkflow, data.runId]);

  const handleRespondCheckpoint = useCallback(
    async (action: "resume" | "abort") => {
      if (busyAction || !data.pendingCheckpoint) return;
      setActionError(null);
      setBusyAction(`checkpoint-${action}`);
      try {
        await respondWorkflow({
          runId: data.runId,
          checkpointId: data.pendingCheckpoint.id,
          action,
          response:
            action === "resume"
              ? { approved: true, action: "approve" }
              : undefined,
          reason:
            action === "abort" ? "Aborted from workflow card" : undefined,
        });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, data.pendingCheckpoint, data.runId, respondWorkflow]
  );

  const displayTitle = data.title?.trim() || data.runId;
  const showRunIdPill = Boolean(data.title?.trim() && data.title.trim() !== data.runId);

  return (
    <View
      style={[
        {
          borderRadius: 10,
          backgroundColor: c.surface1,
          marginVertical: 4,
          overflow: "hidden",
          maxWidth: "100%",
        },
        data.status === "failed"
          ? { borderWidth: 1, borderColor: withAlpha(c.statusDanger, 0.45) }
          : data.status === "waiting"
            ? { borderWidth: 1, borderColor: withAlpha(c.statusWarning, 0.45) }
            : raisedRing(c),
      ]}
    >
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: 12,
          paddingTop: 11,
          paddingBottom: 10,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            flex: 1,
            minWidth: 0,
          }}
        >
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: 7,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: statusTint(
                runStatus === "running" ? c.accent : statusColor(c, runStatus),
                c
              ),
              borderWidth: 1,
              borderColor: withAlpha(
                runStatus === "running" ? c.accent : statusColor(c, runStatus),
                0.28
              ),
            }}
          >
            {data.status === "running" ? (
              <StatusRing color={accentSignal} ringSize={12} frameSize={15} />
            ) : (
              <Icon
                name={data.status === "failed" ? "Wrench" : "Workflow"}
                size={15}
                color={accentSignal}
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
                  fontSize: 13.5,
                  lineHeight: 18,
                  fontWeight: "600",
                  color: c.foreground,
                  fontFamily: showRunIdPill ? undefined : monoFontFamily,
                  flexShrink: 1,
                }}
              >
                {displayTitle}
              </Text>
              {showRunIdPill ? <MetaChip theme={theme} label={data.runId} /> : null}
            </View>

            <Text
              numberOfLines={1}
              style={[
                tabularNums,
                {
                  fontSize: 11.5,
                  lineHeight: 16,
                  color:
                    data.status === "failed"
                      ? c.statusDanger
                      : c.foregroundMuted,
                },
              ]}
            >
              {[
                data.currentPhase ?? "Dynamic Workflow",
                phases.length > 0 ? `${completedStages}/${phases.length} stages` : "",
                elapsed,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
        </View>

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
            cachedCount={data.cachedStepsCount}
            compact={compact}
          />
          <StatusPill theme={theme} status={runStatus} />
          <StageViewToggle
            theme={theme}
            mode={viewMode}
            onChange={setViewMode}
          />
          <WorkflowSourceButton
            key={data.runId}
            runId={data.runId}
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
              disabled={busyAction !== null}
              onPress={() => void handleCancel()}
            />
          ) : (
            <ActionButton
              theme={theme}
              icon="Trash2"
              accessibilityLabel="Delete workflow run"
              variant="ghost"
              compact={compact}
              disabled={busyAction !== null}
              onPress={() => void handleDelete()}
            />
          )}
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
            backgroundColor:
              data.status === "failed"
                ? c.statusDanger
                : data.status === "waiting"
                  ? c.statusWarning
                  : data.status === "completed"
                    ? c.statusSuccess
                    : c.accent,
          }}
        />
      </View>

      <View style={{ padding: 12, gap: 10 }}>
        <StageView
          mode={viewMode}
          columnWidth={248}
          theme={theme}
          phases={phases}
          runStatus={data.status}
          currentPhase={data.currentPhase}
          resetKey={data.runId}
          compact={compact}
          disabled={busyAction !== null}
          onRetryAgent={(agentName) => void handleRetryAgent(agentName)}
          onRetryRun={data.error ? undefined : () => void handleRetryAgent("")}
        />

        {data.status === "waiting" && data.pendingCheckpoint ? (
          <CheckpointBanner
            theme={theme}
            checkpoint={data.pendingCheckpoint}
            compact={compact}
            disabled={busyAction !== null}
            onApprove={() => void handleRespondCheckpoint("resume")}
            onAbort={() => void handleRespondCheckpoint("abort")}
          />
        ) : null}

        {data.error ? (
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
                <Icon name="TriangleAlert" size={14} color={c.statusDanger} />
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
                title={busyAction === "retry-run" ? "Retrying…" : "Retry Run"}
                icon="RotateCw"
                variant="primary"
                compact={compact}
                disabled={busyAction !== null}
                onPress={() => void handleRetryAgent("")}
              />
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
              {data.error}
            </Text>
          </View>
        ) : null}

        {data.artifacts && data.artifacts.length > 0 ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 6,
              paddingTop: 2,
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
            {data.artifacts.map((art) => (
              <MetaChip
                key={art.id}
                theme={theme}
                icon="FileText"
                label={art.size ? `${art.title} · ${art.size}` : art.title}
              />
            ))}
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
    </View>
  );
}
