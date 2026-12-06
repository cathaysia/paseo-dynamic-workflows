import type { PaseoAgentPermissionResponse } from "@getpaseo/client";

/** Loose view of a pending permission request reported by a subagent. */
export interface PendingPermission {
  id: string;
  name?: string;
  title?: string;
  description?: string;
  kind?: string;
  input?: unknown;
}

const MAX_INPUT_CHARS = 1500;

/** Narrow the daemon's pending-permission payload to what we need, dropping malformed entries. */
export function readPendingPermissions(raw: unknown): PendingPermission[] {
  if (!Array.isArray(raw)) return [];
  const result: PendingPermission[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || rec.id.length === 0) continue;
    result.push({
      id: rec.id,
      name: typeof rec.name === "string" ? rec.name : undefined,
      title: typeof rec.title === "string" ? rec.title : undefined,
      description:
        typeof rec.description === "string" ? rec.description : undefined,
      kind: typeof rec.kind === "string" ? rec.kind : undefined,
      input: rec.input,
    });
  }
  return result;
}

function stringifyInput(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  return text.length > MAX_INPUT_CHARS
    ? `${text.slice(0, MAX_INPUT_CHARS)}\n… (truncated)`
    : text;
}

/** Checkpoint prompt shown to the initiator when a subagent is blocked on a permission. */
export function buildPermissionPrompt(
  agentName: string,
  request: PendingPermission
): string {
  const lines = [
    `Subagent '${agentName}' is blocked waiting for a permission decision.`,
    request.title ? `Request: ${request.title}` : undefined,
    request.name ? `Tool: ${request.name}` : undefined,
    request.kind ? `Kind: ${request.kind}` : undefined,
    request.description ? `Details: ${request.description}` : undefined,
  ].filter((line): line is string => Boolean(line));
  const input = stringifyInput(request.input);
  if (input) lines.push(`Input:\n${input}`);
  lines.push(
    "",
    'Answer with respond_dynamic_workflow action "resume" and response ' +
      '{"behavior":"allow"} to approve, or {"behavior":"deny","message":"<why>"} to refuse. ' +
      "Only approve what is within the scope of the user's request; anything else is treated as a denial."
  );
  return lines.join("\n");
}

const ALLOW_WORDS = new Set(["allow", "approve", "approved", "yes", "y", "ok"]);

/**
 * Convert the initiator's checkpoint response into a daemon permission
 * response. Anything that is not an unambiguous approval is a denial, so a
 * malformed answer can never grant access by accident.
 */
export function parsePermissionDecision(
  response: unknown
): PaseoAgentPermissionResponse {
  if (typeof response === "string") {
    return ALLOW_WORDS.has(response.trim().toLowerCase())
      ? { behavior: "allow" }
      : denial(response);
  }
  if (typeof response === "boolean") {
    return response ? { behavior: "allow" } : denial();
  }
  if (response && typeof response === "object") {
    const rec = response as Record<string, unknown>;
    const message = typeof rec.message === "string" ? rec.message : undefined;
    if (rec.behavior === "allow" || rec.allow === true || rec.approve === true) {
      return { behavior: "allow" };
    }
    return denial(message);
  }
  return denial();
}

function denial(message?: string): PaseoAgentPermissionResponse {
  const trimmed = message?.trim();
  return {
    behavior: "deny",
    message: trimmed ? trimmed : "Permission denied by workflow initiator",
  };
}

/** The initiator could not (or did not) settle a subagent's permission request. */
export class PermissionResolutionError extends Error {
  constructor(agentName: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Subagent '${agentName}' permission request was not resolved: ${detail}`
    );
    this.name = "PermissionResolutionError";
  }
}

/** Checkpoint answer used internally when the permission was settled elsewhere (e.g. the Paseo UI). */
export const EXTERNALLY_RESOLVED_ANSWER = "__permission_resolved_externally__";

export function isExternallyResolvedAnswer(answer: unknown): boolean {
  return answer === EXTERNALLY_RESOLVED_ANSWER;
}

/** Errors from respondToPermission that only mean "someone else already answered". */
export function isAlreadyResolvedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:already|no longer|not found|unknown|no such|no pending|resolved)\b/i.test(
    msg
  );
}

/**
 * Watches an agent's snapshot updates and reports every awaited permission id
 * that disappears from `pendingPermissions`, i.e. was answered outside the
 * workflow. Returns an unsubscribe function.
 */
export function watchExternalPermissionResolution(options: {
  agent: {
    id: string;
    subscribe?: (handler: (update: any) => void) => () => void;
  };
  requestIds: readonly string[];
  onResolved: (requestId: string) => void;
}): () => void {
  const { agent, requestIds, onResolved } = options;
  if (typeof agent.subscribe !== "function") return () => {};
  const fired = new Set<string>();
  return agent.subscribe((update: unknown) => {
    const rec = update as
      | { kind?: string; agent?: { id?: string; pendingPermissions?: unknown } }
      | null
      | undefined;
    if (rec?.kind !== "upsert" || rec.agent?.id !== agent.id) return;
    const pending = rec.agent.pendingPermissions;
    if (!Array.isArray(pending)) return;
    const stillPending = new Set(
      pending.map((p) => (p as { id?: unknown } | null)?.id)
    );
    for (const id of requestIds) {
      if (!stillPending.has(id) && !fired.has(id)) {
        fired.add(id);
        onResolved(id);
      }
    }
  });
}
