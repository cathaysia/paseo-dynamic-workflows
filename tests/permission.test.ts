import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPermissionPrompt,
  isAlreadyResolvedError,
  parsePermissionDecision,
  readPendingPermissions,
  watchExternalPermissionResolution,
} from "../server/engine/permission.ts";

describe("subagent permission helpers", () => {
  it("approves only unambiguous allow answers", () => {
    for (const answer of [
      { behavior: "allow" },
      { approve: true },
      { allow: true },
      "allow",
      " Approve ",
      "yes",
      true,
    ]) {
      assert.deepEqual(parsePermissionDecision(answer), { behavior: "allow" });
    }
  });

  it("denies everything else, keeping the initiator's message", () => {
    const denied = parsePermissionDecision({
      behavior: "deny",
      message: "out of scope",
    });
    assert.deepEqual(denied, { behavior: "deny", message: "out of scope" });

    for (const answer of [
      undefined,
      null,
      false,
      "maybe",
      "",
      42,
      [],
      {},
      { behavior: "allowed" },
      { approve: "true" },
    ]) {
      const decision = parsePermissionDecision(answer);
      assert.equal(decision.behavior, "deny", JSON.stringify(answer));
    }
  });

  it("drops malformed pending permission entries", () => {
    assert.deepEqual(readPendingPermissions(undefined), []);
    assert.deepEqual(readPendingPermissions("nope"), []);
    assert.deepEqual(
      readPendingPermissions([
        null,
        { name: "no-id" },
        { id: "" },
        { id: "p1", name: "Bash", title: 5, input: { cmd: "ls" } },
      ]),
      [
        {
          id: "p1",
          name: "Bash",
          title: undefined,
          description: undefined,
          kind: undefined,
          input: { cmd: "ls" },
        },
      ]
    );
  });

  it("renders a prompt with the request details and truncates huge input", () => {
    const prompt = buildPermissionPrompt("coder", {
      id: "p1",
      name: "Bash",
      title: "Run command",
      input: { cmd: "x".repeat(5000) },
    });
    assert.match(prompt, /Subagent 'coder' is blocked/);
    assert.match(prompt, /Tool: Bash/);
    assert.match(prompt, /respond_dynamic_workflow/);
    assert.match(prompt, /truncated/);
    assert.ok(prompt.length < 2500);
  });

  it("recognizes already-resolved errors but not real failures", () => {
    assert.equal(isAlreadyResolvedError(new Error("request already resolved")), true);
    assert.equal(isAlreadyResolvedError("Unknown permission request"), true);
    assert.equal(isAlreadyResolvedError(new Error("connection reset")), false);
  });

  it("reports each awaited request once when it leaves pendingPermissions", () => {
    let handler: ((update: unknown) => void) | undefined;
    let unsubscribed = false;
    const resolved: string[] = [];
    const stop = watchExternalPermissionResolution({
      agent: {
        id: "a1",
        subscribe: (h) => {
          handler = h;
          return () => {
            unsubscribed = true;
          };
        },
      },
      requestIds: ["p1", "p2"],
      onResolved: (id) => resolved.push(id),
    });

    const upsert = (id: string, pending?: string[]) => ({
      kind: "upsert",
      agent: { id, pendingPermissions: pending?.map((x) => ({ id: x })) },
    });
    handler!(upsert("other-agent", []));
    handler!(upsert("a1", undefined));
    handler!({ kind: "remove", agentId: "a1" });
    handler!(upsert("a1", ["p1", "p2"]));
    assert.deepEqual(resolved, []);

    handler!(upsert("a1", ["p2"]));
    handler!(upsert("a1", ["p2"]));
    assert.deepEqual(resolved, ["p1"]);
    handler!(upsert("a1", []));
    assert.deepEqual(resolved, ["p1", "p2"]);

    stop();
    assert.equal(unsubscribed, true);
  });

  it("is a no-op for agents that cannot be subscribed to", () => {
    const stop = watchExternalPermissionResolution({
      agent: { id: "a1" },
      requestIds: ["p1"],
      onResolved: () => assert.fail("must not fire"),
    });
    stop();
  });
});
