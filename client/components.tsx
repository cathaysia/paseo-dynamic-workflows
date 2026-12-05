import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type {
  WorkflowCheckpoint,
  WorkflowPhase,
  WorkflowWorkerItem,
} from "../shared/types";
import { StatusRing } from "./status-ring";
import {
  monoFontFamily,
  raisedRing,
  statusColor,
  statusIconName,
  statusLabel,
  statusTextColor,
  statusTint,
  tabularNums,
  withAlpha,
  type SemanticStatus,
} from "./theme";

export type StageViewMode = "lanes" | "list";
export type DependencyHighlight =
  | "selected"
  | "upstream"
  | "downstream"
  | "sameAgent"
  | "dimmed"
  | "none";

/** Where a worker sits in the sequence of stages that reuse the same agent. */
export interface AgentReuse {
  /** 1-based position among all stages that use this agent. */
  index: number;
  /** Number of stages that use this agent. */
  total: number;
  /** Title of the previous stage that used this agent, if any. */
  previousPhase?: string;
}

/**
 * Detects agents used by more than one stage. Keyed by `${phaseIdx}:${workerIdx}`;
 * agents used in a single stage have no entry.
 */
export function computeAgentReuse(
  phases: readonly WorkflowPhase[]
): Map<string, AgentReuse> {
  const byName = new Map<string, Array<{ key: string; phase: string }>>();
  phases.forEach((phase, pIdx) => {
    (phase.workers ?? []).forEach((worker, wIdx) => {
      const list = byName.get(worker.name) ?? [];
      list.push({ key: `${pIdx}:${wIdx}`, phase: phase.title });
      byName.set(worker.name, list);
    });
  });

  const result = new Map<string, AgentReuse>();
  for (const uses of byName.values()) {
    if (uses.length < 2) continue;
    uses.forEach((use, i) => {
      result.set(use.key, {
        index: i + 1,
        total: uses.length,
        previousPhase: i > 0 ? uses[i - 1].phase : undefined,
      });
    });
  }
  return result;
}

function countReusedWorkers(
  reuse: ReadonlyMap<string, AgentReuse>,
  phaseIdx: number,
  workerCount: number
): number {
  let count = 0;
  for (let w = 0; w < workerCount; w++) {
    const entry = reuse.get(`${phaseIdx}:${w}`);
    if (entry && entry.index > 1) count++;
  }
  return count;
}

export function formatElapsed(startedAt?: number, completedAt?: number): string {
  if (!startedAt) return "";
  const end = completedAt ?? Date.now();
  const diffSec = Math.max(0, Math.round((end - startedAt) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}m ${secs}s`;
}

export function StatusIcon({
  status,
  size,
  color,
}: {
  status: SemanticStatus;
  size: number;
  color: string;
}) {
  return status === "running" ? (
    <StatusRing color={color} ringSize={size} />
  ) : (
    <Icon name={statusIconName(status)} size={size} color={color} />
  );
}

export function StatusPill({
  theme,
  status,
  label,
}: {
  theme: PluginTheme;
  status: SemanticStatus;
  label?: string;
}) {
  const c = theme.colors;
  const fg = statusTextColor(c, status);
  const tintBase = status === "running" ? fg : statusColor(c, status);

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: statusTint(tintBase, c),
        borderWidth: 1,
        borderColor: withAlpha(tintBase, 0.28),
      }}
    >
      <StatusIcon status={status} size={11} color={fg} />
      <Text
        numberOfLines={1}
        style={[
          tabularNums,
          {
            fontSize: 11,
            lineHeight: 14,
            fontWeight: "600",
            color: fg,
          },
        ]}
      >
        {label ?? statusLabel(status)}
      </Text>
    </View>
  );
}

export function CachePill({
  theme,
  cachedCount,
  compact = false,
}: {
  theme: PluginTheme;
  cachedCount: number;
  compact?: boolean;
}) {
  if (cachedCount <= 0) return null;
  const c = theme.colors;
  const fg = c.statusSuccess;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: statusTint(fg, c),
        borderWidth: 1,
        borderColor: withAlpha(fg, 0.24),
      }}
    >
      <Icon name="Zap" size={11} color={fg} />
      <Text
        numberOfLines={1}
        style={[
          tabularNums,
          {
            fontSize: 11,
            lineHeight: 14,
            fontWeight: "600",
            color: fg,
          },
        ]}
      >
        {compact ? `${cachedCount} cached` : `${cachedCount} cached · 0 tokens`}
      </Text>
    </View>
  );
}

export function MetaChip({
  theme,
  label,
  icon,
  mono = true,
  tone,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  mono?: boolean;
  tone?: string;
}) {
  const c = theme.colors;
  const fg = tone ?? c.foregroundMuted;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
        backgroundColor: tone ? statusTint(tone, c) : c.surface2,
        borderWidth: 1,
        borderColor: tone ? withAlpha(tone, 0.26) : c.border,
        maxWidth: "100%",
      }}
    >
      {icon ? <Icon name={icon} size={10} color={fg} /> : null}
      <Text
        numberOfLines={1}
        style={[
          tabularNums,
          {
            fontSize: 11,
            lineHeight: 14,
            fontWeight: "500",
            color: fg,
            fontFamily: mono ? monoFontFamily : undefined,
          },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

export function ActionButton({
  theme,
  title,
  icon,
  variant = "secondary",
  compact = false,
  disabled = false,
  onPress,
  accessibilityLabel,
  style,
}: {
  theme: PluginTheme;
  title?: string;
  icon?: string;
  variant?: ButtonVariant;
  compact?: boolean;
  disabled?: boolean;
  onPress: () => void;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const c = theme.colors;
  const height = compact ? 36 : 28;
  const fg =
    variant === "primary"
      ? c.accentForeground
      : variant === "danger"
        ? c.statusDanger
        : variant === "ghost"
          ? c.foregroundMuted
          : c.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          minHeight: height,
          paddingHorizontal: title ? (compact ? 12 : 9) : compact ? 9 : 6,
          borderRadius: 6,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          opacity: disabled ? 0.45 : pressed ? 0.82 : 1,
          ...(variant === "primary"
            ? { backgroundColor: c.accent }
            : variant === "danger"
              ? {
                  backgroundColor: statusTint(c.statusDanger, c),
                  borderWidth: 1,
                  borderColor: withAlpha(c.statusDanger, 0.35),
                }
              : variant === "ghost"
                ? { backgroundColor: pressed ? c.surface2 : "transparent" }
                : {
                    backgroundColor: pressed ? c.surface1 : c.surface2,
                    borderWidth: 1,
                    borderColor: c.border,
                  }),
        },
        style,
      ]}
    >
      {icon ? <Icon name={icon} size={13} color={fg} /> : null}
      {title ? (
        <Text
          numberOfLines={1}
          style={[
            tabularNums,
            {
              fontSize: 12,
              lineHeight: 16,
              fontWeight: variant === "primary" ? "600" : "500",
              color: fg,
            },
          ]}
        >
          {title}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function StageViewToggle({
  theme,
  mode,
  onChange,
}: {
  theme: PluginTheme;
  mode: StageViewMode;
  onChange: (mode: StageViewMode) => void;
}) {
  const c = theme.colors;
  const options: ReadonlyArray<{ id: StageViewMode; icon: string; label: string }> = [
    { id: "lanes", icon: "Columns3", label: "Horizontal swimlanes" },
    { id: "list", icon: "ListTree", label: "Vertical list" },
  ];

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        padding: 2,
        borderRadius: 6,
        backgroundColor: c.surface0,
        borderWidth: 1,
        borderColor: c.border,
        gap: 2,
      }}
    >
      {options.map((opt) => {
        const active = mode === opt.id;
        return (
          <Pressable
            key={opt.id}
            accessibilityRole="button"
            accessibilityLabel={opt.label}
            onPress={() => onChange(opt.id)}
            style={{
              width: 24,
              height: 22,
              borderRadius: 4,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: active ? c.surface2 : "transparent",
            }}
          >
            <Icon
              name={opt.icon}
              size={12}
              color={active ? c.foreground : c.foregroundMuted}
            />
          </Pressable>
        );
      })}
    </View>
  );
}

function workerKeys(worker: WorkflowWorkerItem): string[] {
  const keys = [worker.name];
  if (worker.id && worker.id !== worker.name) keys.push(worker.id);
  return keys;
}

function computeDependencyRelation(
  phases: readonly WorkflowPhase[],
  selectedKey: string | null
): {
  selectedWorker: WorkflowWorkerItem | null;
  upstreamKeys: Set<string>;
  downstreamKeys: Set<string>;
} {
  const upstreamKeys = new Set<string>();
  const downstreamKeys = new Set<string>();
  if (!selectedKey) {
    return { selectedWorker: null, upstreamKeys, downstreamKeys };
  }

  const allWorkers = phases.flatMap((p) => p.workers ?? []);
  const selectedWorker =
    allWorkers.find((w) => workerKeys(w).includes(selectedKey)) ?? null;
  if (!selectedWorker) {
    return { selectedWorker: null, upstreamKeys, downstreamKeys };
  }

  const selectedAliases = new Set(workerKeys(selectedWorker));
  for (const dep of selectedWorker.dependsOn ?? []) {
    upstreamKeys.add(dep);
    const target = allWorkers.find((w) => workerKeys(w).includes(dep));
    if (target) {
      for (const k of workerKeys(target)) upstreamKeys.add(k);
    }
  }

  for (const w of allWorkers) {
    if ((w.dependsOn ?? []).some((dep) => selectedAliases.has(dep))) {
      for (const k of workerKeys(w)) downstreamKeys.add(k);
    }
  }

  return { selectedWorker, upstreamKeys, downstreamKeys };
}

export function WorkerTile({
  theme,
  worker,
  disabled,
  highlight = "none",
  fillRow = true,
  reuse,
  onSelect,
  onRetryAgent,
}: {
  theme: PluginTheme;
  worker: WorkflowWorkerItem;
  disabled?: boolean;
  highlight?: DependencyHighlight;
  fillRow?: boolean;
  reuse?: AgentReuse;
  onSelect?: () => void;
  onRetryAgent?: (agentName: string) => void;
}) {
  const c = theme.colors;
  const wStatus = worker.status as SemanticStatus;
  const fg = statusTextColor(c, wStatus);
  const isRunning = worker.status === "running";
  const isFailed = worker.status === "failed";
  const isCached = worker.status === "cached";

  const statusText = !fillRow
    ? isCached
      ? "0t"
      : worker.duration && worker.duration !== "running"
        ? worker.duration
        : statusLabel(wStatus)
    : isRunning
      ? worker.duration && worker.duration !== "running"
        ? `Running · ${worker.duration}`
        : "Running"
      : isCached
        ? "Cached · 0t"
        : worker.duration
          ? `${statusLabel(wStatus)} · ${worker.duration}`
          : statusLabel(wStatus);

  const borderColor =
    highlight === "selected"
      ? c.accent
      : highlight === "sameAgent"
        ? withAlpha(c.accent, 0.6)
        : highlight === "upstream" || highlight === "downstream"
        ? statusTextColor(c, "running")
        : isRunning
          ? withAlpha(fg, 0.45)
          : isFailed
            ? withAlpha(c.statusDanger, 0.45)
            : c.border;

  const containerStyle: ViewStyle = {
    ...(fillRow ? { flex: 1, minWidth: 0 } : { width: "100%" }),
    backgroundColor: highlight === "selected" ? c.surface1 : c.surface0,
    borderRadius: 8,
    padding: 9,
    gap: 6,
    borderWidth: 1,
    borderColor,
    opacity: highlight === "dimmed" ? 0.42 : 1,
  };

  const inner = (
    <>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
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
          <StatusIcon status={wStatus} size={13} color={fg} />
          <Text
            numberOfLines={1}
            style={{
              fontSize: 12,
              lineHeight: 16,
              fontWeight: "600",
              color: c.foreground,
              fontFamily: monoFontFamily,
              flexShrink: 1,
            }}
          >
            {worker.name}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: statusTint(
                wStatus === "running" ? fg : statusColor(c, wStatus),
                c
              ),
            }}
          >
            <Text
              numberOfLines={1}
              style={[
                tabularNums,
                {
                  fontSize: 10,
                  lineHeight: 13,
                  fontWeight: "600",
                  color: fg,
                },
              ]}
            >
              {statusText}
            </Text>
          </View>
          {onRetryAgent ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Retry ${worker.name}`}
              disabled={disabled}
              onPress={() => onRetryAgent(worker.name)}
              style={({ pressed }) => ({
                width: 22,
                height: 22,
                borderRadius: 5,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? c.surface2 : "transparent",
                opacity: disabled ? 0.4 : 1,
              })}
            >
              <Icon name="RotateCw" size={11} color={c.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {highlight === "upstream" ||
      highlight === "downstream" ||
      highlight === "sameAgent" ||
      reuse ||
      worker.model ||
      worker.worktree ||
      (worker.dependsOn && worker.dependsOn.length > 0) ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 4,
          }}
        >
          {highlight === "upstream" ? (
            <MetaChip
              theme={theme}
              label="upstream"
              tone={statusTextColor(c, "running")}
            />
          ) : null}
          {highlight === "downstream" ? (
            <MetaChip
              theme={theme}
              label="downstream"
              tone={statusTextColor(c, "running")}
            />
          ) : null}
          {highlight === "sameAgent" ? (
            <MetaChip theme={theme} label="same agent" tone={c.accent} />
          ) : null}
          {reuse ? (
            <MetaChip
              theme={theme}
              icon={reuse.index > 1 ? "RotateCw" : undefined}
              label={
                reuse.index > 1
                  ? `#${reuse.index}/${reuse.total}${reuse.previousPhase ? ` after ${reuse.previousPhase}` : ""}`
                  : `#1/${reuse.total} reused later`
              }
              tone={reuse.index > 1 ? c.accent : undefined}
            />
          ) : null}
          {worker.model ? <MetaChip theme={theme} label={worker.model} /> : null}
          {worker.worktree ? (
            <MetaChip theme={theme} icon="GitBranch" label={worker.worktree} />
          ) : null}
          {worker.dependsOn && worker.dependsOn.length > 0 ? (
            <MetaChip
              theme={theme}
              label={`← ${worker.dependsOn.join(", ")}`}
            />
          ) : null}
        </View>
      ) : null}

      {worker.outputSnippet ? (
        <View
          style={{
            backgroundColor: c.surface1,
            borderRadius: 6,
            paddingHorizontal: 7,
            paddingVertical: 5,
            borderWidth: 1,
            borderColor: withAlpha(c.border, 0.7),
          }}
        >
          <Text
            numberOfLines={2}
            style={{
              fontSize: 11,
              lineHeight: 15,
              color: isFailed ? c.statusDanger : c.foregroundMuted,
              fontFamily: monoFontFamily,
            }}
          >
            {worker.outputSnippet}
          </Text>
        </View>
      ) : null}
    </>
  );

  if (onSelect) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Inspect dependencies for ${worker.name}`}
        onPress={onSelect}
        style={containerStyle}
      >
        {inner}
      </Pressable>
    );
  }

  return <View style={containerStyle}>{inner}</View>;
}

export function resolvePhaseStatus(
  phase: WorkflowPhase,
  index: number,
  total: number,
  runStatus: string,
  currentPhase?: string
): SemanticStatus {
  if (phase.status) return phase.status;
  if (currentPhase && currentPhase === phase.title && runStatus === "running") {
    return "running";
  }
  if (currentPhase && currentPhase === phase.title && runStatus === "waiting") {
    return "waiting";
  }
  if (runStatus === "failed" && index === total - 1) return "failed";
  if (runStatus === "cancelled" && index === total - 1) return "cancelled";
  return "completed";
}

export function CheckpointBanner({
  theme,
  checkpoint,
  compact = false,
  disabled = false,
  onApprove,
  onAbort,
}: {
  theme: PluginTheme;
  checkpoint: WorkflowCheckpoint;
  compact?: boolean;
  disabled?: boolean;
  onApprove?: () => void;
  onAbort?: () => void;
}) {
  const c = theme.colors;
  return (
    <View
      style={{
        borderRadius: 8,
        padding: 10,
        gap: 8,
        backgroundColor: statusTint(c.statusWarning, c),
        borderWidth: 1,
        borderColor: withAlpha(c.statusWarning, 0.42),
      }}
    >
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 6,
            flex: 1,
            minWidth: 0,
          }}
        >
          <Icon name="Clock" size={14} color={c.statusWarning} />
          <Text
            numberOfLines={1}
            style={{
              fontSize: 12,
              lineHeight: 16,
              fontWeight: "600",
              color: c.statusWarning,
              flexShrink: 1,
            }}
          >
            {checkpoint.title || checkpoint.phase || "Waiting for initiator"}
          </Text>
          <MetaChip theme={theme} label={checkpoint.id} />
        </View>

        {onApprove || onAbort ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {onApprove ? (
              <ActionButton
                theme={theme}
                title="Approve"
                icon="Check"
                variant="primary"
                compact={compact}
                disabled={disabled}
                onPress={onApprove}
              />
            ) : null}
            {onAbort ? (
              <ActionButton
                theme={theme}
                title="Abort"
                icon="X"
                variant="danger"
                compact={compact}
                disabled={disabled}
                onPress={onAbort}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      <Text
        selectable
        numberOfLines={8}
        style={{
          fontSize: 11.5,
          lineHeight: 17,
          color: c.foreground,
        }}
      >
        {checkpoint.prompt}
      </Text>
    </View>
  );
}

function GateBox({
  theme,
  gate,
  compact,
  disabled,
  onRetryRun,
}: {
  theme: PluginTheme;
  gate: NonNullable<WorkflowPhase["gate"]>;
  compact: boolean;
  disabled: boolean;
  onRetryRun?: () => void;
}) {
  const c = theme.colors;
  return (
    <View
      style={{
        borderRadius: 7,
        padding: 9,
        gap: 6,
        backgroundColor: c.surface0,
        borderWidth: 1,
        borderColor:
          gate.status === "failed"
            ? withAlpha(c.statusDanger, 0.45)
            : c.border,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            flex: 1,
            minWidth: 0,
          }}
        >
          <Icon
            name="Terminal"
            size={12}
            color={
              gate.status === "failed"
                ? c.statusDanger
                : gate.status === "passed"
                  ? c.statusSuccess
                  : c.foregroundMuted
            }
          />
          <Text
            numberOfLines={1}
            style={{
              fontSize: 11.5,
              lineHeight: 15,
              fontWeight: "600",
              color: c.foreground,
              fontFamily: monoFontFamily,
              flexShrink: 1,
            }}
          >
            $ {gate.command}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <MetaChip
            theme={theme}
            label={
              gate.status === "passed" || gate.status === "failed"
                ? `exit ${gate.exitCode}`
                : gate.status
            }
            tone={
              gate.status === "passed"
                ? c.statusSuccess
                : gate.status === "failed"
                  ? c.statusDanger
                  : undefined
            }
          />
          {gate.status === "failed" && onRetryRun ? (
            <ActionButton
              theme={theme}
              title="Retry Run"
              icon="RotateCw"
              variant="primary"
              compact={compact}
              disabled={disabled}
              onPress={onRetryRun}
            />
          ) : null}
        </View>
      </View>

      {gate.output ? (
        <Text
          numberOfLines={5}
          style={{
            fontSize: 11,
            lineHeight: 15.5,
            color:
              gate.status === "failed" ? c.statusDanger : c.foregroundMuted,
            fontFamily: monoFontFamily,
          }}
        >
          {gate.output}
        </Text>
      ) : null}
    </View>
  );
}

function chunkRows<T>(items: readonly T[], columns: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += columns) {
    rows.push(items.slice(i, i + columns));
  }
  return rows;
}

export function StageSwimlanes({
  theme,
  phases,
  runStatus,
  currentPhase,
  resetKey,
  columnWidth = 256,
  compact = false,
  disabled = false,
  onRetryAgent,
  onRetryRun,
}: {
  theme: PluginTheme;
  phases: readonly WorkflowPhase[];
  runStatus: string;
  currentPhase?: string;
  resetKey?: string;
  columnWidth?: number;
  compact?: boolean;
  disabled?: boolean;
  onRetryAgent?: (agentName: string) => void;
  onRetryRun?: () => void;
}) {
  const c = theme.colors;
  const [selectedWorkerKey, setSelectedWorkerKey] = useState<string | null>(null);

  useEffect(() => {
    setSelectedWorkerKey(null);
  }, [resetKey]);

  const depState = useMemo(
    () => computeDependencyRelation(phases, selectedWorkerKey),
    [phases, selectedWorkerKey]
  );
  const agentReuse = useMemo(() => computeAgentReuse(phases), [phases]);
  const selectedAgentName = depState.selectedWorker?.name ?? null;

  if (phases.length === 0) {
    return (
      <View
        style={{
          paddingVertical: 14,
          paddingHorizontal: 12,
          borderRadius: 8,
          backgroundColor: c.surface0,
          ...raisedRing(c),
        }}
      >
        <Text style={{ fontSize: 12, color: c.foregroundMuted }}>
          Waiting for the first stage to start…
        </Text>
      </View>
    );
  }

  return (
    <View style={{ gap: 8 }}>
      {depState.selectedWorker ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 9,
            paddingVertical: 5,
            borderRadius: 6,
            backgroundColor: c.surface0,
            borderWidth: 1,
            borderColor: withAlpha(c.accent, 0.35),
          }}
        >
          <Text
            numberOfLines={1}
            style={[
              tabularNums,
              {
                fontSize: 11.5,
                color: c.foregroundMuted,
                flex: 1,
              },
            ]}
          >
            Focus:{" "}
            <Text style={{ color: c.foreground, fontFamily: monoFontFamily, fontWeight: "600" }}>
              {depState.selectedWorker.name}
            </Text>
            {" · "}
            {depState.selectedWorker.dependsOn?.length ?? 0} upstream
            {" · "}
            {depState.downstreamKeys.size > 0 ? "linked downstream" : "leaf node"}
            {selectedAgentName
              ? (() => {
                  const stages = phases.filter((p) =>
                    (p.workers ?? []).some((w) => w.name === selectedAgentName)
                  ).length;
                  return stages > 1 ? ` · reused in ${stages} stages` : "";
                })()
              : ""}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setSelectedWorkerKey(null)}
            style={{ paddingHorizontal: 6, paddingVertical: 2 }}
          >
            <Text style={{ fontSize: 11, color: statusTextColor(c, "running"), fontWeight: "600" }}>
              Clear
            </Text>
          </Pressable>
        </View>
      ) : null}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator
        contentContainerStyle={{
          flexDirection: "row",
          alignItems: "flex-start",
          paddingBottom: 4,
        }}
      >
        {phases.map((phase, idx) => {
          const pStatus = resolvePhaseStatus(
            phase,
            idx,
            phases.length,
            runStatus,
            currentPhase
          );
          const fg = statusTextColor(c, pStatus);
          const workers = phase.workers ?? [];
          const activeCount = workers.filter((w) => w.status === "running").length;
          const reusedCount = countReusedWorkers(agentReuse, idx, workers.length);
          const isLast = idx === phases.length - 1;

          const nextPhase = !isLast ? phases[idx + 1] : null;
          const nextStatus = nextPhase
            ? resolvePhaseStatus(
                nextPhase,
                idx + 1,
                phases.length,
                runStatus,
                currentPhase
              )
            : null;
          const connectorColor =
            nextStatus === "running"
              ? statusTextColor(c, "running")
              : nextStatus === "failed"
                ? c.statusDanger
                : nextStatus === "completed"
                  ? c.statusSuccess
                  : c.border;

          return (
            <View
              key={`${idx}:${phase.title}`}
              style={{ flexDirection: "row", alignItems: "flex-start" }}
            >
              <View
                style={{
                  width: columnWidth,
                  borderRadius: 9,
                  backgroundColor: c.surface1,
                  borderWidth: 1,
                  borderColor:
                    pStatus === "running"
                      ? withAlpha(fg, 0.42)
                      : pStatus === "failed"
                        ? withAlpha(c.statusDanger, 0.45)
                        : c.border,
                  overflow: "hidden",
                }}
              >
                {pStatus === "running" || pStatus === "failed" ? (
                  <View
                    style={{
                      height: 2,
                      width: "100%",
                      backgroundColor:
                        pStatus === "failed" ? c.statusDanger : c.accent,
                    }}
                  />
                ) : null}

                <View
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: c.border,
                    backgroundColor: c.surface0,
                    gap: 4,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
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
                      <StatusIcon status={pStatus} size={13} color={fg} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12,
                          lineHeight: 16,
                          fontWeight: "600",
                          color:
                            pStatus === "pending"
                              ? c.foregroundMuted
                              : pStatus === "failed"
                                ? c.statusDanger
                                : c.foreground,
                          flexShrink: 1,
                        }}
                      >
                        {phase.title}
                      </Text>
                    </View>

                    <Text
                      style={[
                        tabularNums,
                        {
                          fontSize: 10.5,
                          fontWeight: "600",
                          color: fg,
                        },
                      ]}
                    >
                      #{idx + 1}
                    </Text>
                  </View>

                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 5,
                    }}
                  >
                    <Text
                      style={[
                        tabularNums,
                        { fontSize: 10.5, color: c.foregroundMuted },
                      ]}
                    >
                      {workers.length > 0
                        ? `${workers.length} worker${workers.length === 1 ? "" : "s"}${activeCount > 0 ? ` · ${activeCount} active` : ""}${reusedCount > 0 ? ` · ${reusedCount} reused` : ""}`
                        : phase.gate
                          ? "Shell gate"
                          : statusLabel(pStatus)}
                    </Text>
                    {phase.rounds && phase.rounds > 1 ? (
                      <MetaChip theme={theme} label={`Round ${phase.rounds}`} />
                    ) : null}
                  </View>
                </View>

                <View style={{ padding: 8, gap: 7 }}>
                  {workers.map((worker, wIdx) => {
                    const keys = workerKeys(worker);
                    const primaryKey = worker.id ?? worker.name;
                    let highlight: DependencyHighlight = "none";
                    if (selectedWorkerKey) {
                      if (keys.includes(selectedWorkerKey)) {
                        highlight = "selected";
                      } else if (
                        selectedAgentName &&
                        worker.name === selectedAgentName
                      ) {
                        highlight = "sameAgent";
                      } else if (keys.some((k) => depState.upstreamKeys.has(k))) {
                        highlight = "upstream";
                      } else if (keys.some((k) => depState.downstreamKeys.has(k))) {
                        highlight = "downstream";
                      } else {
                        highlight = "dimmed";
                      }
                    }

                    return (
                      <WorkerTile
                        key={worker.id ?? `${worker.name}-${wIdx}`}
                        theme={theme}
                        worker={worker}
                        fillRow={false}
                        highlight={highlight}
                        reuse={agentReuse.get(`${idx}:${wIdx}`)}
                        disabled={disabled}
                        onSelect={() =>
                          setSelectedWorkerKey((prev) =>
                            prev === primaryKey ? null : primaryKey
                          )
                        }
                        onRetryAgent={onRetryAgent}
                      />
                    );
                  })}

                  {phase.gate ? (
                    <GateBox
                      theme={theme}
                      gate={phase.gate}
                      compact={compact}
                      disabled={disabled}
                      onRetryRun={onRetryRun}
                    />
                  ) : null}

                  {workers.length === 0 && !phase.gate ? (
                    <View
                      style={{
                        paddingVertical: 10,
                        paddingHorizontal: 8,
                        borderRadius: 6,
                        backgroundColor: c.surface0,
                        borderWidth: 1,
                        borderColor: c.border,
                      }}
                    >
                      <Text style={{ fontSize: 11, color: c.foregroundMuted }}>
                        {pStatus === "pending"
                          ? "Waiting on upstream dependencies…"
                          : pStatus === "running"
                            ? "Stage executing…"
                            : "Completed"}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>

              {!isLast ? (
                <View
                  style={{
                    width: 24,
                    paddingTop: 22,
                    alignItems: "center",
                    justifyContent: "center",
                    flexDirection: "row",
                  }}
                >
                  <View
                    style={{
                      width: 6,
                      height: 1,
                      backgroundColor: withAlpha(connectorColor, 0.65),
                    }}
                  />
                  <Icon name="ChevronRight" size={13} color={connectorColor} />
                </View>
              ) : null}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

export function StagePipeline({
  theme,
  phases,
  runStatus,
  currentPhase,
  resetKey,
  compact = false,
  disabled = false,
  defaultExpandAll = false,
  onRetryAgent,
  onRetryRun,
}: {
  theme: PluginTheme;
  phases: readonly WorkflowPhase[];
  runStatus: string;
  currentPhase?: string;
  resetKey?: string;
  compact?: boolean;
  disabled?: boolean;
  defaultExpandAll?: boolean;
  onRetryAgent?: (agentName: string) => void;
  onRetryRun?: () => void;
}) {
  const c = theme.colors;
  const [toggled, setToggled] = useState<Record<number, boolean>>({});

  useEffect(() => {
    setToggled({});
  }, [resetKey]);

  const agentReuse = useMemo(() => computeAgentReuse(phases), [phases]);

  if (phases.length === 0) {
    return (
      <View
        style={{
          paddingVertical: 14,
          paddingHorizontal: 12,
          borderRadius: 8,
          backgroundColor: c.surface0,
          ...raisedRing(c),
        }}
      >
        <Text style={{ fontSize: 12, color: c.foregroundMuted }}>
          Waiting for the first stage to start…
        </Text>
      </View>
    );
  }

  return (
    <View style={{ gap: 6 }}>
      {phases.map((phase, idx) => {
        const pStatus = resolvePhaseStatus(
          phase,
          idx,
          phases.length,
          runStatus,
          currentPhase
        );
        const fg = statusTextColor(c, pStatus);
        const workers = phase.workers ?? [];
        const activeCount = workers.filter((w) => w.status === "running").length;
        const cachedCount = workers.filter((w) => w.status === "cached").length;
        const reusedCount = countReusedWorkers(agentReuse, idx, workers.length);
        const perRow = compact || workers.length === 1 ? 1 : 2;
        const isLast = idx === phases.length - 1;

        const defaultOpen =
          defaultExpandAll ||
          pStatus === "running" ||
          pStatus === "failed" ||
          (phases.length === 1 && workers.length > 0);
        const expanded = toggled[idx] !== undefined ? toggled[idx] : defaultOpen;
        const hasBody = workers.length > 0 || Boolean(phase.gate);

        const summaryParts: string[] = [];
        if (workers.length > 0) {
          summaryParts.push(
            `${workers.length} worker${workers.length === 1 ? "" : "s"}`
          );
        }
        if (activeCount > 0) {
          summaryParts.push(`${activeCount} active`);
        } else if (cachedCount > 0 && cachedCount === workers.length) {
          summaryParts.push("all cached");
        }
        if (reusedCount > 0) {
          summaryParts.push(`${reusedCount} reused`);
        }
        if (phase.rounds && phase.rounds > 1) {
          summaryParts.push(`Round ${phase.rounds}`);
        }

        return (
          <View key={`${idx}:${phase.title}`} style={{ flexDirection: "row", gap: 10 }}>
            <View style={{ width: 16, alignItems: "center", paddingTop: 10 }}>
              <StatusIcon status={pStatus} size={14} color={fg} />
              {!isLast ? (
                <View
                  style={{
                    width: 1,
                    flex: 1,
                    marginTop: 5,
                    backgroundColor: c.border,
                    minHeight: 10,
                  }}
                />
              ) : null}
            </View>

            <View
              style={{
                flex: 1,
                minWidth: 0,
                borderRadius: 8,
                backgroundColor:
                  pStatus === "running" || pStatus === "failed"
                    ? c.surface1
                    : c.surface0,
                borderWidth: 1,
                borderColor:
                  pStatus === "running"
                    ? withAlpha(fg, 0.35)
                    : pStatus === "failed"
                      ? withAlpha(c.statusDanger, 0.4)
                      : c.border,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                disabled={!hasBody}
                onPress={() =>
                  hasBody &&
                  setToggled((prev) => ({ ...prev, [idx]: !expanded }))
                }
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  backgroundColor: pressed && hasBody ? c.surface2 : "transparent",
                })}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 6,
                    flex: 1,
                    minWidth: 0,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12.5,
                      lineHeight: 17,
                      fontWeight: "600",
                      color:
                        pStatus === "pending"
                          ? c.foregroundMuted
                          : pStatus === "failed"
                            ? c.statusDanger
                            : c.foreground,
                    }}
                  >
                    Stage {idx + 1}: {phase.title}
                  </Text>
                  {summaryParts.length > 0 ? (
                    <Text
                      numberOfLines={1}
                      style={[
                        tabularNums,
                        {
                          fontSize: 11.5,
                          lineHeight: 16,
                          color: c.foregroundMuted,
                        },
                      ]}
                    >
                      · {summaryParts.join(" · ")}
                    </Text>
                  ) : null}
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {phase.gate && !expanded ? (
                    <MetaChip
                      theme={theme}
                      icon="Terminal"
                      label={
                        phase.gate.status === "passed" || phase.gate.status === "failed"
                          ? `exit ${phase.gate.exitCode}`
                          : `gate ${phase.gate.status}`
                      }
                      tone={
                        phase.gate.status === "passed"
                          ? c.statusSuccess
                          : phase.gate.status === "failed"
                            ? c.statusDanger
                            : undefined
                      }
                    />
                  ) : null}
                  {hasBody ? (
                    <Icon
                      name={expanded ? "ChevronDown" : "ChevronRight"}
                      size={13}
                      color={c.foregroundMuted}
                    />
                  ) : null}
                </View>
              </Pressable>

              {expanded && hasBody ? (
                <View
                  style={{
                    borderTopWidth: 1,
                    borderTopColor: c.border,
                    padding: 10,
                    gap: 8,
                  }}
                >
                  {workers.length > 0 ? (
                    <View style={{ gap: 8 }}>
                      {chunkRows(workers, perRow).map(
                        (row, rowIdx) => (
                          <View
                            key={rowIdx}
                            style={{
                              flexDirection: "row",
                              gap: 8,
                            }}
                          >
                            {row.map((worker, wIdx) => (
                              <WorkerTile
                                key={worker.id ?? `${worker.name}-${rowIdx}-${wIdx}`}
                                theme={theme}
                                worker={worker}
                                disabled={disabled}
                                reuse={agentReuse.get(`${idx}:${rowIdx * perRow + wIdx}`)}
                                onRetryAgent={onRetryAgent}
                              />
                            ))}
                            {!compact && workers.length > 1 && row.length === 1 ? (
                              <View style={{ flex: 1 }} />
                            ) : null}
                          </View>
                        )
                      )}
                    </View>
                  ) : null}

                  {phase.gate ? (
                    <GateBox
                      theme={theme}
                      gate={phase.gate}
                      compact={compact}
                      disabled={disabled}
                      onRetryRun={onRetryRun}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function StageView({
  mode,
  columnWidth,
  ...props
}: {
  mode: StageViewMode;
  columnWidth?: number;
  theme: PluginTheme;
  phases: readonly WorkflowPhase[];
  runStatus: string;
  currentPhase?: string;
  resetKey?: string;
  compact?: boolean;
  disabled?: boolean;
  defaultExpandAll?: boolean;
  onRetryAgent?: (agentName: string) => void;
  onRetryRun?: () => void;
}) {
  if (mode === "lanes") {
    return <StageSwimlanes {...props} columnWidth={columnWidth} />;
  }
  return <StagePipeline {...props} />;
}
