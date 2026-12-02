import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { WorkflowPhase, WorkflowWorkerItem } from "../shared/types";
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

export function formatElapsed(startedAt?: number, completedAt?: number): string {
  if (!startedAt) return "";
  const end = completedAt ?? Date.now();
  const diffSec = Math.max(0, Math.round((end - startedAt) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}m ${secs}s`;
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
      <Icon name={statusIconName(status)} size={11} color={fg} />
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

export function WorkerTile({
  theme,
  worker,
  disabled,
  onRetryAgent,
}: {
  theme: PluginTheme;
  worker: WorkflowWorkerItem;
  disabled?: boolean;
  onRetryAgent?: (agentName: string) => void;
}) {
  const c = theme.colors;
  const wStatus = worker.status as SemanticStatus;
  const fg = statusTextColor(c, wStatus);
  const isRunning = worker.status === "running";
  const isFailed = worker.status === "failed";
  const isCached = worker.status === "cached";

  const statusText = isRunning
    ? worker.duration && worker.duration !== "running"
      ? `Running · ${worker.duration}`
      : "Running"
    : isCached
      ? "Cached · 0t"
      : worker.duration
        ? `${statusLabel(wStatus)} · ${worker.duration}`
        : statusLabel(wStatus);

  return (
    <View
      style={[
        {
          flex: 1,
          minWidth: 0,
          backgroundColor: c.surface0,
          borderRadius: 8,
          padding: 10,
          gap: 7,
          borderWidth: 1,
          borderColor: isRunning
            ? withAlpha(fg, 0.45)
            : isFailed
              ? withAlpha(c.statusDanger, 0.45)
              : c.border,
        },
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
            flex: 1,
            minWidth: 0,
          }}
        >
          <Icon name={statusIconName(wStatus)} size={13} color={fg} />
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

        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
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
                  fontSize: 10.5,
                  lineHeight: 14,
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

      {worker.model || worker.worktree || (worker.dependsOn && worker.dependsOn.length > 0) ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 5,
          }}
        >
          {worker.model ? <MetaChip theme={theme} label={worker.model} /> : null}
          {worker.worktree ? (
            <MetaChip
              theme={theme}
              icon="GitBranch"
              label={worker.worktree}
            />
          ) : null}
          {worker.dependsOn && worker.dependsOn.length > 0 ? (
            <MetaChip
              theme={theme}
              label={`dep: ${worker.dependsOn.join(", ")}`}
            />
          ) : null}
        </View>
      ) : null}

      {worker.outputSnippet ? (
        <View
          style={{
            backgroundColor: c.surface1,
            borderRadius: 6,
            paddingHorizontal: 8,
            paddingVertical: 6,
            borderWidth: 1,
            borderColor: withAlpha(c.border, 0.7),
          }}
        >
          <Text
            numberOfLines={2}
            style={{
              fontSize: 11.5,
              lineHeight: 16,
              color: isFailed ? c.statusDanger : c.foregroundMuted,
              fontFamily: monoFontFamily,
            }}
          >
            {worker.outputSnippet}
          </Text>
        </View>
      ) : null}
    </View>
  );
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
  if (runStatus === "failed" && index === total - 1) return "failed";
  if (runStatus === "cancelled" && index === total - 1) return "cancelled";
  return "completed";
}

function chunkRows<T>(items: readonly T[], columns: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += columns) {
    rows.push(items.slice(i, i + columns));
  }
  return rows;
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
        if (phase.rounds && phase.rounds > 1) {
          summaryParts.push(`Round ${phase.rounds}`);
        }

        return (
          <View key={`${idx}:${phase.title}`} style={{ flexDirection: "row", gap: 10 }}>
            <View style={{ width: 16, alignItems: "center", paddingTop: 10 }}>
              <Icon name={statusIconName(pStatus)} size={14} color={fg} />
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
                        phase.gate.status === "pending"
                          ? "gate pending"
                          : `exit ${phase.gate.exitCode}`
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
                      {chunkRows(workers, compact || workers.length === 1 ? 1 : 2).map(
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
                    <View
                      style={{
                        borderRadius: 7,
                        padding: 9,
                        gap: 6,
                        backgroundColor: c.surface0,
                        borderWidth: 1,
                        borderColor:
                          phase.gate.status === "failed"
                            ? withAlpha(c.statusDanger, 0.45)
                            : c.border,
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
                          <Icon
                            name="Terminal"
                            size={12}
                            color={
                              phase.gate.status === "failed"
                                ? c.statusDanger
                                : phase.gate.status === "passed"
                                  ? c.statusSuccess
                                  : c.foregroundMuted
                            }
                          />
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 11.5,
                              lineHeight: 16,
                              fontWeight: "600",
                              color: c.foreground,
                              fontFamily: monoFontFamily,
                              flexShrink: 1,
                            }}
                          >
                            $ {phase.gate.command}
                          </Text>
                        </View>

                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <MetaChip
                            theme={theme}
                            label={
                              phase.gate.status === "pending"
                                ? "pending"
                                : phase.gate.status === "running"
                                  ? "running"
                                  : `exit ${phase.gate.exitCode}`
                            }
                            tone={
                              phase.gate.status === "passed"
                                ? c.statusSuccess
                                : phase.gate.status === "failed"
                                  ? c.statusDanger
                                  : undefined
                            }
                          />
                          {phase.gate.status === "failed" && onRetryRun ? (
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

                      {phase.gate.output ? (
                        <Text
                          numberOfLines={5}
                          style={{
                            fontSize: 11,
                            lineHeight: 16,
                            color:
                              phase.gate.status === "failed"
                                ? c.statusDanger
                                : c.foregroundMuted,
                            fontFamily: monoFontFamily,
                          }}
                        >
                          {phase.gate.output}
                        </Text>
                      ) : null}
                    </View>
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
