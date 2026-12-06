import type { WorkflowRunner } from "../../server/engine/runner.ts";

export const TEST_DEFAULT_SUBAGENT_MODEL = "codex/gpt-5.4";

/**
 * The engine no longer falls back to a hardcoded provider/model. A real run
 * always inherits one from its parent agent, so mirror that for tests that do
 * not exercise model selection themselves. Inputs that already set
 * `subagentModel` or `defaultProvider` are left untouched.
 */
export function withDefaultSubagentModel<T extends WorkflowRunner>(
  runner: T
): T {
  const originalStart = runner.start.bind(runner);
  runner.start = ((...args: Parameters<WorkflowRunner["start"]>) => {
    const [input, ...rest] = args;
    const hasModel = Boolean(
      input.subagentModel?.trim() || input.defaultProvider?.trim()
    );
    return originalStart(
      hasModel
        ? input
        : { ...input, subagentModel: TEST_DEFAULT_SUBAGENT_MODEL },
      ...rest
    );
  }) as WorkflowRunner["start"];
  return runner;
}
