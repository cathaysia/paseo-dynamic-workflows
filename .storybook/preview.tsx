import type { PluginTheme } from "@getpaseo/plugin";
import { PluginRpcProvider } from "@getpaseo/plugin/client/host";
import type { Preview } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { StorybookThemeContext } from "./paseo-ui-mock";

/** Official Paseo default dark theme (subtle teal-green charcoal + forest emerald). */
export const paseoDarkTheme: PluginTheme = {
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

/** Official Paseo default light theme. */
export const paseoLightTheme: PluginTheme = {
  colors: {
    surface0: "#FFFFFF",
    surface1: "#FAFAFA",
    surface2: "#F4F4F5",
    border: "#E4E4E7",
    foreground: "#1A1A1E",
    foregroundMuted: "#71717A",
    accent: "#20744A",
    accentForeground: "#FFFFFF",
    statusSuccess: "#3E704A",
    statusWarning: "#7B5D39",
    statusDanger: "#9D433B",
  },
};

/** Backwards-compatible export alias. */
export const mockPaseoTheme = paseoDarkTheme;

const preview: Preview = {
  decorators: [
    (Story, context) => {
      const [queryClient] = useState(() => new QueryClient());
      const theme = (context.args as any)?.theme ?? paseoDarkTheme;
      const bg = theme?.colors?.surface0 ?? "#181B1A";
      return (
        <QueryClientProvider client={queryClient}>
          <StorybookThemeContext.Provider value={theme}>
            <PluginRpcProvider
              invoke={async (method: string, input: unknown) => {
                console.log("[Storybook Mock RPC]", method, input);
                if (method === "workflow.source") {
                  return {
                    path: ".paseo/workflows/security-scan.ts",
                    source: [
                      'phase("Review");',
                      'const findings = await agent("reviewer").ask<string>("Review the changes.");',
                      "report(findings);",
                      'return { status: "reviewed", findings };',
                      "",
                    ].join("\n"),
                  };
                }
                return { success: true };
              }}
              subscribe={() => {
                const release = () => {};
                return Object.assign(release, {
                  ready: Promise.resolve(),
                  release: async () => {},
                });
              }}
            >
              <div
                style={{
                  minHeight: "100vh",
                  backgroundColor: bg,
                  color: theme?.colors?.foreground ?? "#FAFAFA",
                  padding: context.title.startsWith("Timeline/") ? 24 : 0,
                }}
              >
                <div
                  style={
                    context.title.startsWith("Timeline/")
                      ? { maxWidth: 820, margin: "0 auto" }
                      : { height: "100vh", display: "flex", flexDirection: "column" }
                  }
                >
                  <Story />
                </div>
              </div>
            </PluginRpcProvider>
          </StorybookThemeContext.Provider>
        </QueryClientProvider>
      );
    },
  ],
  parameters: {
    layout: "fullscreen",
    backgrounds: {
      default: "paseo-dark",
      values: [
        { name: "paseo-dark", value: "#181B1A" },
        { name: "paseo-light", value: "#FFFFFF" },
      ],
    },
  },
};

export default preview;
