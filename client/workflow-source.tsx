import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useState } from "react";
import { Platform, Text, View } from "react-native";
import { getWorkflowSourceRpc } from "../shared/contracts";
import { ActionButton } from "./components";
import { isLightTheme, monoFontFamily } from "./theme";
import { loadWorkflowSourceFont } from "./web";

interface WorkflowSourceProps {
  runId: string;
  theme: PluginTheme;
  compact?: boolean;
}

function WorkflowSourceCode({
  source,
  theme,
}: {
  source: string;
  theme: PluginTheme;
}) {
  useEffect(() => {
    void loadWorkflowSourceFont().catch(() => {
      // Keep the system monospace fallback if the custom font cannot load.
    });
  }, []);
  const highlightTheme = isLightTheme(theme.colors)
    ? "github-light"
    : "github-dark";
  const highlight = useQuery({
    queryKey: ["workflow.source.highlight", source, highlightTheme],
    queryFn: async () => {
      const { highlightWorkflowSource } = await import("./source-highlighter");
      return highlightWorkflowSource(source, highlightTheme);
    },
    staleTime: Infinity,
    retry: false,
  });

  return (
    <ScrollView
      tabIndex={0}
      accessibilityLabel="Workflow source code"
      style={{
        flex: 1,
        minHeight: 0,
        backgroundColor: highlight.data?.bg ?? theme.colors.surface0,
        borderRadius: 6,
      }}
      contentContainerStyle={{ flexGrow: 1 }}
    >
      <ScrollView
        horizontal
        tabIndex={0}
        accessibilityLabel="Scroll workflow source horizontally"
        contentContainerStyle={{ padding: 12, flexGrow: 1 }}
      >
        <Text
          selectable
          style={{
            fontFamily:
              Platform.OS === "web"
                ? '"Workflow Fira Code", monospace'
                : monoFontFamily,
            fontSize: 14,
            lineHeight: 22,
            color: highlight.data?.fg ?? theme.colors.foreground,
          }}
        >
          {highlight.data
            ? highlight.data.tokens.map((line, lineIndex) => (
                <Fragment key={lineIndex}>
                  {lineIndex > 0 ? "\n" : null}
                  {line.map((token) => (
                    <Text key={token.offset} style={{ color: token.color }}>
                      {token.content}
                    </Text>
                  ))}
                </Fragment>
              ))
            : source}
        </Text>
      </ScrollView>
    </ScrollView>
  );
}

function WorkflowSourceContent({ runId, theme, compact }: WorkflowSourceProps) {
  const c = theme.colors;
  const getSource = useRpc(getWorkflowSourceRpc);
  const toast = useToast();
  const query = useQuery({
    queryKey: ["workflow.source", runId],
    queryFn: () => getSource({ runId }),
    retry: false,
    refetchOnWindowFocus: false,
  });

  if (query.isPending || query.isFetching) {
    return (
      <Text accessibilityLiveRegion="polite" style={{ color: c.foregroundMuted }}>
        Loading workflow source…
      </Text>
    );
  }

  if (query.isError) {
    return (
      <View style={{ gap: 12 }}>
        <Text accessibilityRole="alert" style={{ color: c.statusDanger }}>
          Failed to load workflow source: {query.error.message}
        </Text>
        <ActionButton
          theme={theme}
          title="Retry"
          icon="RotateCw"
          compact={compact}
          disabled={query.isFetching}
          onPress={() => void query.refetch()}
        />
      </View>
    );
  }

  const source = query.data;
  if (!source) {
    return (
      <Text style={{ color: c.foregroundMuted }}>
        Source is unavailable for this workflow run.
      </Text>
    );
  }

  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text
            selectable
            numberOfLines={2}
            ellipsizeMode="middle"
            accessibilityLabel={source.path ?? "Inline workflow"}
            style={{ color: c.foreground, fontFamily: monoFontFamily, fontSize: 12 }}
          >
            {source.path ?? "Inline workflow"}
          </Text>
          {source.path ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
              Current file contents
            </Text>
          ) : null}
        </View>
        <ActionButton
          theme={theme}
          title="Copy"
          icon="Copy"
          accessibilityLabel="Copy workflow source"
          compact={compact}
          onPress={() => {
            void copyText(source.source).then(
              () => toast.show("Workflow source copied"),
              () => toast.error("Failed to copy workflow source")
            );
          }}
        />
      </View>
      <WorkflowSourceCode source={source.source} theme={theme} />
    </>
  );
}

export function WorkflowSourceButton(props: WorkflowSourceProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ActionButton
        theme={props.theme}
        title="Source"
        icon="FileCode2"
        accessibilityLabel="View workflow source"
        compact={props.compact}
        onPress={() => setOpen(true)}
      />
      <Modal title="Workflow source" open={open} onOpenChange={setOpen}>
        <Modal.Content
          scrollable={false}
          style={{ backgroundColor: props.theme.colors.surface1 }}
          contentContainerStyle={{ flex: 1, minHeight: 0, padding: 16, gap: 12 }}
        >
          {open ? <WorkflowSourceContent {...props} /> : null}
        </Modal.Content>
      </Modal>
    </>
  );
}
