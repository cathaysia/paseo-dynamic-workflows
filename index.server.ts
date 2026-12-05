import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  cancelWorkflowRpc,
  deleteWorkflowRpc,
  getWorkflowStatusRpc,
  getWorkflowSourceRpc,
  listWorkflowsRpc,
  respondWorkflowRpc,
  retryAgentRpc,
  runWorkflowRpc,
  watchAgentWorkflowsSub,
  watchWorkflowCardSub,
  watchWorkflowSummariesSub,
} from "./shared/contracts";
import {
  DEFAULT_WORKFLOW_SETTINGS,
  workflowSettingsDefinition,
  type WorkflowSettings,
} from "./shared/settings";
import { createWorkflowAgentTools } from "./server/agent-tools";
import { WorkflowCache } from "./server/engine/cache";
import { WorkflowRunner } from "./server/engine/runner";
import { applyWorkflowSessionOpen } from "./server/session-hook";
import { readWorkflowSource } from "./server/source";
import {
  createAgentWorkflowsSubscriptionHandler,
  createWorkflowCardSubscriptionHandler,
  createWorkflowSummariesSubscriptionHandler,
} from "./server/watchers";

const cache = new WorkflowCache();
const runner = new WorkflowRunner(cache);

export default function contribute(server: PluginServerContext) {
  let currentSettings: WorkflowSettings = DEFAULT_WORKFLOW_SETTINGS;
  const settingsHandle = server.registerSettings(workflowSettingsDefinition);

  const applySettingsState = (
    state: Awaited<ReturnType<typeof settingsHandle.read>>
  ) => {
    if (state.status === "ready") {
      currentSettings = state.values;
    }
  };

  const settingsReady = settingsHandle
    .read()
    .then(applySettingsState)
    .catch(() => {});

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    applySettingsState(state);
  });

  const agentTools = createWorkflowAgentTools(
    runner,
    cache,
    () => currentSettings
  );

  server.handle(runWorkflowRpc, async (input, { paseo }) => {
    await settingsReady;
    const started = runner.start(
      {
        ...input,
        maxConcurrency:
          input.maxConcurrency ?? currentSettings.defaultMaxConcurrency,
        subagentModel:
          input.subagentModel ||
          (currentSettings.defaultSubagentModel.trim() || undefined),
      },
      paseo
    );
    void started.promise.catch(() => {});
    return started.status;
  });

  server.handle(getWorkflowStatusRpc, async (input) => {
    return cache.getRun(input.runId);
  });

  server.handle(getWorkflowSourceRpc, async (input) => {
    return readWorkflowSource(cache.getRunInput(input.runId));
  });

  server.handle(listWorkflowsRpc, async (input) => {
    return cache.listRuns(input.limit);
  });

  server.handle(cancelWorkflowRpc, async (input) => {
    return await runner.cancel(input.runId);
  });

  server.handle(retryAgentRpc, async (input, { paseo }) => {
    const started = runner.startRetryAgent(input.runId, input.agentName, paseo, {
      subagentModel: input.subagentModel,
      agentModels: input.agentModels,
    });
    void started.promise.catch(() => {});
    return started.status;
  });

  server.handle(respondWorkflowRpc, async (input) => {
    const resumed = await runner.respondCheckpoint(input);
    void resumed.promise.catch(() => {});
    return resumed.status;
  });

  server.handle(deleteWorkflowRpc, async (input) => {
    await runner.cancel(input.runId);
    cache.deleteRun(input.runId);
    runner.forgetRun(input.runId);
    return { success: true };
  });

  server.handle(
    watchWorkflowSummariesSub,
    createWorkflowSummariesSubscriptionHandler(cache)
  );

  server.handle(
    watchAgentWorkflowsSub,
    createAgentWorkflowsSubscriptionHandler(cache)
  );

  server.handle(
    watchWorkflowCardSub,
    createWorkflowCardSubscriptionHandler(cache)
  );

  const removeSessionHook = server.addHook(
    "agent.open.before",
    async ({ request }) => {
      await settingsReady;
      return applyWorkflowSessionOpen(request, currentSettings, agentTools);
    }
  );

  // Paseo's Collapse turns mode folds every row between the turn trigger and
  // the turn's final assistant reply. Promote workflow cards that landed inside
  // the folded slice to right after the reply so they stay visible.
  const removeTurnAfterHook = server.addHook(
    "agent.turn.after",
    async ({ agent, turnId }, { paseo }) => {
      await runner.promoteFoldedTimelineCards(agent.id, paseo, { turnId });
    }
  );

  // Best-effort skill symlink when running directly from a source checkout.
  try {
    const baseDir =
      typeof import.meta !== "undefined" && import.meta.dirname
        ? import.meta.dirname
        : process.cwd();
    const sourceSkillDir = join(baseDir, "skills", "dynamic-workflows");
    if (existsSync(join(sourceSkillDir, "SKILL.md"))) {
      const globalSkillsDir = join(homedir(), ".agents", "skills");
      const targetLink = join(globalSkillsDir, "dynamic-workflows");
      if (!existsSync(globalSkillsDir)) {
        mkdirSync(globalSkillsDir, { recursive: true });
      }
      if (!existsSync(targetLink)) {
        symlinkSync(sourceSkillDir, targetLink, "dir");
      }
    }
  } catch {
    // Bundled plugin installs inject the prompt directly via agent.open.before.
  }

  return () => {
    removeSessionHook();
    removeTurnAfterHook();
    void unsubscribeSettings();
  };
}
