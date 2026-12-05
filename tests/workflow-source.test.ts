import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { readWorkflowSource } from "../server/source.ts";

function createDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "paseo-workflow-source-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

describe("readWorkflowSource", () => {
  it("preserves inline source including whitespace", async () => {
    const source = '\n  phase("Read");\r\nreturn "✓";\n';
    assert.deepEqual(
      await readWorkflowSource({ cwd: ".", script: source }),
      { source }
    );
  });

  it("reads relative paths against the saved workflow directory", async (t) => {
    const cwd = createDirectory(t);
    const source = '\nphase("Relative");\n';
    writeFileSync(join(cwd, "workflow.ts"), source);

    assert.deepEqual(
      await readWorkflowSource({ cwd, path: "workflow.ts" }),
      { source, path: "workflow.ts" }
    );
  });

  it("reads an absolute path without executing its contents", async (t) => {
    const cwd = createDirectory(t);
    const path = join(cwd, "workflow.ts");
    const marker = Symbol.for(path);
    t.after(() => {
      Reflect.deleteProperty(globalThis, marker);
    });
    const source = `globalThis[Symbol.for(${JSON.stringify(path)})] = true;\n`;
    writeFileSync(path, source);

    const result = await readWorkflowSource({ cwd: ".", path });

    assert.equal(Reflect.has(globalThis, marker), false);
    assert.deepEqual(result, {
      source,
      path,
    });
  });

  it("uses the file when both a path and inline script are saved", async (t) => {
    const cwd = createDirectory(t);
    const source = 'return "file";\n';
    writeFileSync(join(cwd, "workflow.ts"), source);

    assert.deepEqual(
      await readWorkflowSource({
        cwd,
        path: "workflow.ts",
        script: 'return "inline";',
      }),
      { source, path: "workflow.ts" }
    );
  });

  it("returns null for historical runs without input or nonempty source", async (t) => {
    const cwd = createDirectory(t);
    writeFileSync(join(cwd, "empty.ts"), " \n\t");

    assert.equal(await readWorkflowSource(null), null);
    assert.equal(await readWorkflowSource({ cwd }), null);
    assert.equal(await readWorkflowSource({ cwd, script: " \n\t" }), null);
    assert.equal(
      await readWorkflowSource({ cwd, path: "empty.ts", script: "return 1;" }),
      null
    );
  });

  it("surfaces missing files instead of falling back to inline source", async (t) => {
    const cwd = createDirectory(t);

    await assert.rejects(
      readWorkflowSource({ cwd, path: "missing.ts", script: "return 1;" }),
      { code: "ENOENT" }
    );
  });

  it("surfaces errors when the source path is a directory", {
    skip: process.platform === "freebsd",
  }, async (t) => {
    const cwd = createDirectory(t);

    await assert.rejects(
      readWorkflowSource({ cwd, path: "." }),
      { code: "EISDIR" }
    );
  });
});
