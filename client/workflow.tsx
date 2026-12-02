import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { ConnectedWorkflowInspector } from "./workflow-panel";

export interface WorkflowScreenExtraProps {
  onOpenSettings?: () => void;
}

export function WorkflowScreen({
  theme,
  layout,
  onOpenSettings,
}: PluginScreenProps & WorkflowScreenExtraProps) {
  return (
    <ConnectedWorkflowInspector
      theme={theme}
      compact={layout.compact}
      onOpenSettings={onOpenSettings}
    />
  );
}
