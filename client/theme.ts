import type { PluginTheme } from "@getpaseo/plugin";
import { Platform, type TextStyle, type ViewStyle } from "react-native";

export type Colors = PluginTheme["colors"];

export const FALLBACK_PASEO_DARK_THEME: PluginTheme = {
  colors: {
    surface0: "#181B1A",
    surface1: "#1E2120",
    surface2: "#272A29",
    border: "#252B2A",
    foreground: "#FAFAFA",
    foregroundMuted: "#A1A5A4",
    accent: "#20744A",
    accentForeground: "#FFFFFF",
    statusSuccess: "#6CB17B",
    statusWarning: "#C09664",
    statusDanger: "#D8847B",
  },
};

export function resolveTheme(theme?: PluginTheme | null): PluginTheme {
  if (!theme?.colors) return FALLBACK_PASEO_DARK_THEME;
  return {
    colors: {
      ...FALLBACK_PASEO_DARK_THEME.colors,
      ...theme.colors,
    },
  };
}

function parseRgb(color: string | undefined): number[] | null {
  if (typeof color !== "string") return null;
  const trimmed = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed);
  if (hex) {
    const raw =
      hex[1].length === 3
        ? [...hex[1]].map((ch) => ch + ch)
        : (hex[1].match(/../g) ?? []);
    return raw.map((pair) => parseInt(pair, 16));
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(trimmed);
  return rgb ? rgb.slice(1, 4).map(Number) : null;
}

export function isLightTheme(colors: Colors): boolean {
  const rgb = parseRgb(colors.surface0);
  if (!rgb) return false;
  const [r, g, b] = rgb.map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4;
}

export function withAlpha(color: string, alpha: number): string {
  const rgb = parseRgb(color);
  return rgb ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})` : color;
}

export function statusTint(color: string, colors: Colors): string {
  return withAlpha(color, isLightTheme(colors) ? 0.12 : 0.16);
}

export function raisedRing(colors: Colors): ViewStyle {
  return {
    borderWidth: 1,
    borderColor: colors.border,
  };
}

export type SemanticStatus =
  | "running"
  | "waiting"
  | "completed"
  | "cached"
  | "passed"
  | "failed"
  | "cancelled"
  | "pending";

export function statusColor(colors: Colors, status: SemanticStatus): string {
  switch (status) {
    case "running":
      return colors.accent;
    case "waiting":
      return colors.statusWarning;
    case "completed":
    case "cached":
    case "passed":
      return colors.statusSuccess;
    case "failed":
      return colors.statusDanger;
    case "cancelled":
      return colors.statusWarning;
    case "pending":
    default:
      return colors.foregroundMuted;
  }
}

const DARK_RUNNING_RING_COLOR = "#5caaf6";
const LIGHT_RUNNING_RING_COLOR = "#268ae0";

export function resolveRunningRingColor(theme?: PluginTheme | null): string {
  const resolved = resolveTheme(theme);
  return isLightTheme(resolved.colors)
    ? LIGHT_RUNNING_RING_COLOR
    : DARK_RUNNING_RING_COLOR;
}

export function statusTextColor(colors: Colors, status: SemanticStatus): string {
  if (status === "running") {
    return isLightTheme(colors) ? colors.accent : colors.statusSuccess;
  }
  return statusColor(colors, status);
}

export function statusIconName(status: SemanticStatus): string {
  switch (status) {
    case "running":
      return "LoaderCircle";
    case "waiting":
      return "Clock";
    case "completed":
    case "passed":
      return "CheckCircle2";
    case "cached":
      return "Zap";
    case "failed":
      return "XCircle";
    case "cancelled":
      return "Ban";
    case "pending":
    default:
      return "Clock";
  }
}

export function statusLabel(status: SemanticStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "waiting":
      return "Waiting";
    case "completed":
      return "Completed";
    case "cached":
      return "Cached";
    case "passed":
      return "Passed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "pending":
    default:
      return "Pending";
  }
}

export const tabularNums: TextStyle = {
  fontVariant: ["tabular-nums"],
};

export const monoFontFamily: string = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "monospace",
});
