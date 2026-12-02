import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Text, View } from "react-native";
import {
  workflowSettingsDefinition,
  type TriggerPolicy,
} from "../shared/settings";

const TRIGGER_OPTIONS: ReadonlyArray<{
  value: TriggerPolicy;
  label: string;
  hint: string;
}> = [
  {
    value: "balanced",
    label: "Balanced (Recommended)",
    hint: "Proactively runs workflows for long multi-stage tasks (3+ phases), parallel fan-out (4+ files), fresh-eyes review, and test-gated loops. Skips quick Q&A and small edits.",
  },
  {
    value: "strict",
    label: "Strict (Large tasks only)",
    hint: "Only triggers for large parallel batches (6+ files), explicit multi-round verification loops, or requested multi-agent work.",
  },
  {
    value: "manual",
    label: "Manual only",
    hint: "Agents only invoke workflows when you explicitly ask for one or run /workflow.",
  },
];

const CONCURRENCY_OPTIONS = [
  { value: "2", label: "2 parallel workers" },
  { value: "4", label: "4 parallel workers (default)" },
  { value: "6", label: "6 parallel workers" },
  { value: "8", label: "8 parallel workers" },
] as const;

export function WorkflowSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(workflowSettingsDefinition);
  const c = theme.colors;

  if (settings.status === "loading") {
    return (
      <View style={{ padding: 24, alignItems: "center" }}>
        <ActivityIndicator
          accessibilityLabel="Loading Dynamic Workflows settings"
          color={c.foregroundMuted}
        />
      </View>
    );
  }

  if (settings.status !== "ready") {
    return (
      <View style={{ padding: 16, gap: 12 }}>
        <Text style={{ color: c.statusDanger, fontSize: 13 }}>
          {settings.error}
        </Text>
        <SettingsCard>
          <SettingsAction
            label="Reload workflow settings"
            actionLabel="Retry"
            onPress={() => void settings.reload()}
          />
          {settings.status === "invalid" ? (
            <SettingsAction
              label="Reset invalid workflow settings to defaults"
              actionLabel="Reset"
              disabled={settings.saving}
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
        {settings.saveError ? (
          <Text style={{ color: c.statusDanger, fontSize: 12 }}>
            {settings.saveError}
          </Text>
        ) : null}
      </View>
    );
  }

  const values = settings.values;
  const activePolicy =
    TRIGGER_OPTIONS.find((opt) => opt.value === values.triggerPolicy) ??
    TRIGGER_OPTIONS[0];

  const savePatch = (patch: Partial<typeof values>) =>
    void settings.save({ ...values, ...patch }, settings.revision);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 18, maxWidth: 680 }}
    >
      <SettingsSection
        title="Agent Integration & Auto-Trigger"
        info="Changes apply automatically before each agent's next idle turn via Paseo's agent.open.before hook."
      >
        <SettingsCard>
          <SettingsSwitch
            label="Expose native workflow tools"
            hint="Attaches run_dynamic_workflow, get_dynamic_workflow_status, retry_dynamic_workflow_agent, and cancel_dynamic_workflow to interactive sessions. Workflow subagents never receive these tools."
            value={values.enableAgentTools}
            disabled={settings.saving}
            onValueChange={(enableAgentTools) => savePatch({ enableAgentTools })}
          />
          <SettingsSwitch
            label="Inject trigger guidance in system prompt"
            hint="Appends concise workflow decision rules via appendSystemPrompt so agents proactively use workflows on qualifying tasks. Disable if using Codex older than 0.121.0."
            value={values.injectSystemPrompt}
            disabled={settings.saving || !values.enableAgentTools}
            onValueChange={(injectSystemPrompt) =>
              savePatch({ injectSystemPrompt })
            }
          />
          <SettingsSelect
            label="Auto-trigger threshold"
            hint={activePolicy.hint}
            value={values.triggerPolicy}
            options={TRIGGER_OPTIONS.map(({ value, label }) => ({
              value,
              label,
            }))}
            disabled={
              settings.saving ||
              !values.enableAgentTools ||
              !values.injectSystemPrompt
            }
            onValueChange={(triggerPolicy) => savePatch({ triggerPolicy })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Execution Defaults">
        <SettingsCard>
          <SettingsSelect
            label="Default max concurrency"
            hint="Maximum number of subagent asks running simultaneously when a workflow does not override maxConcurrency."
            value={String(values.defaultMaxConcurrency)}
            options={CONCURRENCY_OPTIONS}
            disabled={settings.saving}
            onValueChange={(raw) =>
              savePatch({ defaultMaxConcurrency: Number(raw) || 4 })
            }
          />
          <SettingsInput
            label="Default subagent model"
            hint="Optional provider/model override (e.g. claude/sonnet or codex/gpt-5.4). Leave empty to inherit the parent agent's provider."
            placeholder="Inherit parent agent provider"
            initialValue={values.defaultSubagentModel}
            disabled={settings.saving}
            onChangeText={(defaultSubagentModel) =>
              savePatch({ defaultSubagentModel })
            }
          />
        </SettingsCard>
      </SettingsSection>

      {settings.saveError ? (
        <Text
          accessibilityRole="alert"
          style={{ color: c.statusDanger, fontSize: 12 }}
        >
          {settings.saveError}
        </Text>
      ) : null}
    </ScrollView>
  );
}
