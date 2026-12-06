import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { WorkflowCache } from "../server/engine/cache.ts";
import {
  MAX_INLINE_INTERPRETER_CODE_LENGTH,
  MAX_WORLD_RUN_SINGLE_ARG_LENGTH,
  MAX_WORLD_RUN_TOTAL_ARGS_LENGTH,
  MAX_ZX_STATIC_COMMAND_LENGTH,
  MAX_ZX_TOTAL_COMMAND_LENGTH,
  assertWorldRunAllowed,
  assertZxCommandAllowed,
} from "../server/engine/guardrails.ts";
import { WorkflowRunner } from "../server/engine/runner.ts";
import { withDefaultSubagentModel } from "./helpers/default-model.ts";
import { parseDurationMs } from "../server/engine/zx-scope.ts";
import { buildWorkflowSystemPrompt } from "../server/prompt.ts";

function createFixture(t: TestContext) {
  const workDir = mkdtempSync(join(tmpdir(), "paseo-zx-test-"));
  const cleanups: Array<() => Promise<unknown> | unknown> = [];
  let cache: WorkflowCache | undefined;

  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        await cleanups[i]();
      } catch {
        // Run all registered cleanups even if one fails.
      }
    }
    try {
      cache?.close();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  const onCleanup = (fn: () => Promise<unknown> | unknown) => {
    cleanups.push(fn);
  };

  cache = new WorkflowCache(join(workDir, "cache.sqlite"));
  const runner = withDefaultSubagentModel(new WorkflowRunner(cache));
  const paseo = {
    agents: {
      ref() {
        return {
          timeline: {
            async append() {
              return { seq: 1, epoch: "e1" };
            },
          },
        };
      },
      async create(options: Record<string, unknown>) {
        return {
          async send() {},
          async waitForFinish() {
            return {
              status: "idle",
              lastMessage: JSON.stringify({ agent: options.title, ns: "prod" }),
            };
          },
          async archive() {
            return {};
          },
        };
      },
    },
  } as any;

  return { workDir, cache, runner, paseo, onCleanup };
}

function makeTemplate(
  pieces: string[],
  ...args: unknown[]
): [TemplateStringsArray, unknown[]] {
  const tsa = Object.assign([...pieces], {
    raw: [...pieces],
  }) as unknown as TemplateStringsArray;
  return [tsa, args];
}

async function createChildReadyBarrier(
  onCleanup: (fn: () => Promise<void> | void) => void
) {
  let resolvePid!: (pid: number) => void;
  const pidPromise = new Promise<number>((r) => {
    resolvePid = r;
  });
  const srv = createServer((req, res) => {
    res.end("ok");
    const pid = Number((req.url ?? "/").slice(1));
    if (Number.isInteger(pid) && pid > 0) {
      resolvePid(pid);
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  onCleanup(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  return { urlPrefix: `http://127.0.0.1:${addr.port}/`, pidPromise };
}

async function assertProcessDead(pid: number): Promise<void> {
  const deadline = performance.now() + 3_000;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err: any) {
      if (err?.code === "ESRCH") return;
      throw err;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`Expected child process ${pid} to exit after cancellation`);
}

describe("workflow command guardrails", () => {
  it("allows exact-boundary direct commands in world.run and rejects shells, wrappers, shell scripts, and limit+1 payloads", () => {
    assert.doesNotThrow(() => assertWorldRunAllowed("git", ["branch", "--show-current"]));
    assert.doesNotThrow(() =>
      assertWorldRunAllowed("kubectl", ["-n", "prod", "get", "pods", "-o", "json"])
    );
    assert.doesNotThrow(() =>
      assertWorldRunAllowed("node", ["-e", "x".repeat(MAX_INLINE_INTERPRETER_CODE_LENGTH)])
    );
    assert.doesNotThrow(() =>
      assertWorldRunAllowed("kubectl", [
        "apply",
        "-f",
        "a".repeat(MAX_WORLD_RUN_SINGLE_ARG_LENGTH),
      ])
    );
    assert.doesNotThrow(() =>
      assertWorldRunAllowed("kubectl", [
        "a".repeat(1000),
        "b".repeat(1000),
        "c".repeat(MAX_WORLD_RUN_TOTAL_ARGS_LENGTH - 2000),
      ])
    );

    const blockedInvocations: Array<[string, string[], RegExp]> = [
      ["", [], /command must not be empty/i],
      ["   ", [], /command must not be empty/i],
      ["bash", ["-euo pipefail", "-c", "echo hi"], /shell interpreter 'bash'/i],
      ["/bin/sh", ["-c", "ls"], /shell interpreter 'sh'/i],
      ["zsh", ["-c", "echo hi"], /shell interpreter 'zsh'/i],
      ["pwsh", ["-Command", "Get-ChildItem"], /shell interpreter 'pwsh'/i],
      ["cmd.exe", ["/c", "dir"], /shell interpreter 'cmd'/i],
      ["env", ["-u", "FOO", "--", "bash", "-c", "echo hi"], /shell interpreter 'bash'/i],
      ["sudo", ["-u", "root", "env", "timeout", "10", "sh", "-c", "id"], /shell interpreter 'sh'/i],
      ["nice", ["-n", "10", "zsh", "-c", "echo hi"], /shell interpreter 'zsh'/i],
      ["nohup", ["bash", "-c", "echo hi"], /shell interpreter 'bash'/i],
      ["command", ["--", "sh", "-c", "echo hi"], /shell interpreter 'sh'/i],
      ["./scripts/deploy.sh", ["--dry-run"], /shell script/i],
      ["scripts/check.ps1", [], /shell script/i],
      ["python3", ["-c", "import yaml\nprint(1)"], /multiline or oversized inline script/i],
      [
        "python3",
        ["-c", "x".repeat(MAX_INLINE_INTERPRETER_CODE_LENGTH + 1)],
        /multiline or oversized inline script/i,
      ],
      [
        "ruby",
        [`-e=${"a".repeat(MAX_INLINE_INTERPRETER_CODE_LENGTH + 1)}`],
        /multiline or oversized inline script/i,
      ],
      [
        "kubectl",
        ["apply", "-f", "a".repeat(MAX_WORLD_RUN_SINGLE_ARG_LENGTH + 1)],
        new RegExp(`argument\\[2\\].*${MAX_WORLD_RUN_SINGLE_ARG_LENGTH}-char limit`, "i"),
      ],
      [
        "kubectl",
        [
          "a".repeat(1000),
          "b".repeat(1000),
          "c".repeat(MAX_WORLD_RUN_TOTAL_ARGS_LENGTH - 2000 + 1),
        ],
        new RegExp(`total arguments length.*${MAX_WORLD_RUN_TOTAL_ARGS_LENGTH}-char limit`, "i"),
      ],
    ];

    for (const [cmd, args, pattern] of blockedInvocations) {
      assert.throws(() => assertWorldRunAllowed(cmd, args), pattern, `expected ${cmd} to throw`);
    }
  });

  it("enforces exact boundaries, single-line, array-arg, no-chaining, no-heredoc, and no-shell rules on zx $", () => {
    const echoPrefix = "echo ";
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(...makeTemplate(["git branch --show-current"]))
    );
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(
        ...makeTemplate(["\n  kubectl -n ", " get pods -o json  \n"], "prod")
      )
    );
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(...makeTemplate(["echo '$(literal)'"]))
    );
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(...makeTemplate(["git status --short | wc -l"]))
    );
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(...makeTemplate(["echo ok 2>&1"]))
    );
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(...makeTemplate(["echo ok &> out.log"]))
    );
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(
        ...makeTemplate(["echo ", ""], "https://example.com?a=1&b=2")
      )
    );
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(
        ...makeTemplate([echoPrefix + "a".repeat(MAX_ZX_STATIC_COMMAND_LENGTH - echoPrefix.length)])
      )
    );
    // staticText = "echo" (4 chars) + arg (1020 chars) = exact 1024
    assert.doesNotThrow(() =>
      assertZxCommandAllowed(
        ...makeTemplate(["echo ", ""], "a".repeat(MAX_ZX_TOTAL_COMMAND_LENGTH - 4))
      )
    );

    const blockedTemplates: Array<[string[], unknown[], RegExp]> = [
      [[""], [], /command must not be empty/i],
      [["   "], [], /command must not be empty/i],
      [["echo a\necho b"], [], /multiline commands are disabled/i],
      [["echo a\recho b"], [], /multiline commands are disabled/i],
      [["bash -c ", ""], ["echo hi"], /shell interpreter 'bash'/i],
      [["", " -c 'echo hi'"], ["sh"], /shell interpreter 'sh'/i],
      [["", ""], [["bash", "-c", "id"]], /shell interpreter 'bash'/i],
      [["FOO=1 env BAR=2 zsh -c 'id'"], [], /shell interpreter 'zsh'/i],
      [["echo hi | sh"], [], /shell interpreter 'sh'/i],
      [["./scripts/run.sh"], [], /shell script/i],
      [["cd /tmp && git status"], [], /chaining with '&&'/i],
      [["echo a; echo b"], [], /chaining with ';'/i],
      [["false || echo fallback"], [], /chaining with '\|\|'/i],
      [["echo $(whoami)"], [], /command substitution/i],
      [['echo "hello $(whoami)"'], [], /command substitution/i],
      [["echo `whoami`"], [], /command substitution/i],
      [["cat <<EOF"], [], /heredocs/i],
      [["sleep 5 &"], [], /background shell jobs/i],
      [["for x in 1 2"], [], /shell keyword 'for'/i],
      [["if true"], [], /shell keyword 'if'/i],
      [["eval echo hi"], [], /shell keyword 'eval'/i],
      [[". ./env"], [], /shell keyword '\.'/i],
      [["source ./env"], [], /shell keyword 'source'/i],
      [
        ["python3 -c ", ""],
        ["import yaml\nprint(1)"],
        /multiline or oversized inline script/i,
      ],
      [
        ["python3 -c ", ""],
        ["x".repeat(MAX_INLINE_INTERPRETER_CODE_LENGTH + 1)],
        /multiline or oversized inline script/i,
      ],
      [
        [echoPrefix + "a".repeat(MAX_ZX_STATIC_COMMAND_LENGTH - echoPrefix.length + 1)],
        [],
        new RegExp(`command template.*${MAX_ZX_STATIC_COMMAND_LENGTH}-char limit`, "i"),
      ],
      [
        ["echo ", ""],
        ["a".repeat(MAX_ZX_TOTAL_COMMAND_LENGTH - 4 + 1)],
        new RegExp(`rendered command.*${MAX_ZX_TOTAL_COMMAND_LENGTH}-char limit`, "i"),
      ],
    ];

    for (const [pieces, args, pattern] of blockedTemplates) {
      assert.throws(
        () => assertZxCommandAllowed(...makeTemplate(pieces, ...args)),
        pattern,
        `expected template ${JSON.stringify(pieces)} to throw`
      );
    }
  });
});

describe("scoped zx() execution, isolation, stdin, fetch, and cancellation", () => {
  it("deterministically isolates concurrent zx() scopes (cwd, env, fs, promises, glob) without mutating host state", async (t) => {
    const { workDir, runner, paseo } = createFixture(t);
    const dirA = join(workDir, "service-a");
    const dirB = join(workDir, "service-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(join(dirA, "config.yaml"), "name: alpha\nport: 8081\n", "utf-8");
    writeFileSync(join(dirA, "only-a.yaml"), "svc: a\n", "utf-8");
    writeFileSync(join(dirB, "config.yaml"), "name: beta\nport: 8082\n", "utf-8");
    writeFileSync(join(dirB, "only-b.yaml"), "svc: b\n", "utf-8");

    const hostCwdBefore = process.cwd();
    const envBefore = process.env.PASEO_ZX_SCOPE_MARKER;

    const run = await runner.run(
      {
        cwd: workDir,
        script: `
          phase("Plan");
          const plan = await agent("planner").ask<{ ns: string }>("Return namespace");

          phase("Parallel scoped zx");
          let aChangedDir!: () => void;
          let bChangedDir!: () => void;
          const waitA = new Promise<void>((r) => { aChangedDir = r; });
          const waitB = new Promise<void>((r) => { bChangedDir = r; });
          const nodeBin = ${JSON.stringify(process.execPath)};
          const printMarker = "console.log(process.env.PASEO_ZX_SCOPE_MARKER)";

          const [resA, resB] = await Promise.all([
            zx(async ({ $, cd, cwd, env, fs, YAML, glob }) => {
              cd("service-a");
              env.PASEO_ZX_SCOPE_MARKER = "alpha";
              aChangedDir();
              await waitB;
              const pwdOut = (await $\`pwd\`).stdout.trim();
              const parsed = YAML.parse(await fs.promises.readFile("config.yaml", "utf-8"));
              await fs.copyFile("only-a.yaml", "copied-a.yaml");
              const copied = await fs.readFile("copied-a.yaml", "utf-8");
              const matched = (await glob("*.yaml")).sort();
              const marker = (await $\`\${nodeBin} -e \${printMarker}\`).stdout.trim();
              return { pwd: pwdOut, scopeCwd: cwd(), parsed, copied, matched, marker, ns: plan.ns };
            }),
            zx(async (s) => {
              await waitA;
              s.cd("service-b");
              s.env.PASEO_ZX_SCOPE_MARKER = "beta";
              bChangedDir();
              const pwdOut = (await s.$\`pwd\`).stdout.trim();
              const parsed = s.YAML.parse(await s.fs.readFile("config.yaml", "utf-8"));
              const matched = (await s.glob("*.yaml")).sort();
              const marker = (await s.$\`\${nodeBin} -e \${printMarker}\`).stdout.trim();
              return {
                pwd: pwdOut,
                scopeCwd: s.cwd(),
                parsed,
                matched,
                marker,
                topYaml: zx.YAML.parse("ok: true"),
              };
            }),
          ]);

          return { resA, resB };
        `,
      },
      paseo
    );

    assert.equal(run.status, "completed", run.error);
    assert.equal(process.cwd(), hostCwdBefore);
    assert.equal(process.env.PASEO_ZX_SCOPE_MARKER, envBefore);
    assert.equal(realpathSync(run.result.resA.pwd), realpathSync(dirA));
    assert.equal(realpathSync(run.result.resA.scopeCwd), realpathSync(dirA));
    assert.equal(realpathSync(run.result.resB.pwd), realpathSync(dirB));
    assert.equal(realpathSync(run.result.resB.scopeCwd), realpathSync(dirB));
    assert.deepEqual(run.result.resA.parsed, { name: "alpha", port: 8081 });
    assert.deepEqual(run.result.resB.parsed, { name: "beta", port: 8082 });
    assert.equal(run.result.resA.copied, "svc: a\n");
    assert.equal(readFileSync(join(dirA, "copied-a.yaml"), "utf-8"), "svc: a\n");
    assert.deepEqual(run.result.resA.matched, ["config.yaml", "copied-a.yaml", "only-a.yaml"]);
    assert.deepEqual(run.result.resB.matched, ["config.yaml", "only-b.yaml"]);
    assert.equal(run.result.resA.marker, "alpha");
    assert.equal(run.result.resB.marker, "beta");
    assert.equal(run.result.resA.ns, "prod");
    assert.deepEqual(run.result.resB.topYaml, { ok: true });
    assert.equal(run.phases[1].gate?.status, "passed");
  });

  it("supports large stdin payloads, world.run EPIPE/timeout/ENOENT, .nothrow(), and scoped pipe targets", async (t) => {
    const { workDir, runner, paseo } = createFixture(t);
    mkdirSync(join(workDir, "pipe-dir"), { recursive: true });
    const stdinReaderCode =
      "const fs=require('fs');const s=fs.readFileSync(0,'utf8');console.log(s.length+':'+s.slice(0,5));";

    const run = await runner.run(
      {
        cwd: workDir,
        script: `
          const largePayload = "hello-" + "x".repeat(4000);
          const nodeBin = ${JSON.stringify(process.execPath)};

          const worldRes = await phase("World Stdin & Errors", async ({ world }) => {
            const ok = await world.run(nodeBin, ["-e", ${JSON.stringify(stdinReaderCode)}], {
              input: largePayload,
            });
            const earlyExit = await world.run(nodeBin, ["-e", "process.exit(0)"], {
              input: "y".repeat(65536),
            });
            const timedOut = await world.run(nodeBin, ["-e", "setTimeout(() => {}, 10000)"], {
              timeoutMs: 100,
            });
            const missingBin = await world.run("nonexistent-paseo-binary-xyz", []);
            return {
              stdout: ok.stdout.trim(),
              earlyExitCode: earlyExit.exitCode,
              timedOutCode: timedOut.exitCode,
              timedOutStderr: timedOut.stderr,
              missingBinCode: missingBin.exitCode,
            };
          });

          const zxRes = await phase("Zx Stdin & Pipe", async ({ zx }) => {
            return await zx(async ({ $, cd }) => {
              cd("pipe-dir");
              const readerCode = ${JSON.stringify(stdinReaderCode)};
              const exitCodeScript = "process.exit(7)";
              const stdinOut = await $({ input: largePayload })\`\${nodeBin} -e \${readerCode}\`;
              const piped = await $\`echo hello\`.pipe\`tr a-z A-Z\`;
              await $\`echo piped-file\`.pipe("out.txt");
              const softFail = await $\`\${nodeBin} -e \${exitCodeScript}\`.nothrow();
              return {
                stdinSummary: stdinOut.stdout.trim(),
                piped: piped.stdout.trim(),
                softFailCode: softFail.exitCode,
              };
            });
          });

          return { worldRes, zxRes };
        `,
      },
      paseo
    );

    assert.equal(run.status, "completed", run.error);
    assert.equal(run.result.worldRes.stdout, "4006:hello");
    assert.equal(run.result.worldRes.earlyExitCode, 0);
    assert.equal(run.result.worldRes.timedOutCode, 124);
    assert.match(run.result.worldRes.timedOutStderr, /timed out/i);
    assert.equal(run.result.worldRes.missingBinCode, 1);
    assert.equal(run.result.zxRes.stdinSummary, "4006:hello");
    assert.equal(run.result.zxRes.piped, "HELLO");
    assert.equal(run.result.zxRes.softFailCode, 7);
    assert.equal(readFileSync(join(workDir, "pipe-dir", "out.txt"), "utf-8").trim(), "piped-file");
    assert.equal(run.phases[1].gate?.status, "failed");
    assert.equal(run.phases[1].gate?.exitCode, 7);
  });

  it("fails fast on banned bash/shell calls in world.run, zx $, chained pipes, and aborts upstream piped commands", async (t) => {
    const { workDir, runner, paseo } = createFixture(t);

    const bashWorldRun = await runner.run(
      {
        cwd: workDir,
        script: `
          phase("Bad Bash");
          await world.run("bash", ["-euo pipefail", "-c", "echo nope"]);
        `,
      },
      paseo
    );
    assert.equal(bashWorldRun.status, "failed");
    assert.match(bashWorldRun.error ?? "", /shell interpreter 'bash' is disabled/i);
    assert.equal(bashWorldRun.phases[0].gate?.exitCode, 126);
    assert.equal(bashWorldRun.phases[0].gate?.status, "failed");

    const zxChainedRun = await runner.run(
      {
        cwd: workDir,
        script: `
          phase("Bad Chain");
          await zx(async ({ $ }) => {
            await $\`echo a && echo b\`;
          });
        `,
      },
      paseo
    );
    assert.equal(zxChainedRun.status, "failed");
    assert.match(zxChainedRun.error ?? "", /chaining with '&&' is disabled/i);
    assert.equal(zxChainedRun.phases[0].gate?.exitCode, 126);

    const startPipeGuard = performance.now();
    const zxPipeBashRun = await runner.run(
      {
        cwd: workDir,
        script: `
          phase("Bad Pipe");
          await zx(async ({ $ }) => {
            const nodeBin = ${JSON.stringify(process.execPath)};
            const hang = "setTimeout(() => {}, 30000)";
            await $\`\${nodeBin} -e \${hang}\`.pipe\`sh\`;
          });
        `,
      },
      paseo
    );
    assert.equal(zxPipeBashRun.status, "failed");
    assert.match(zxPipeBashRun.error ?? "", /shell interpreter 'sh' is disabled/i);
    assert.equal(zxPipeBashRun.phases[0].gate?.status, "failed");
    assert.equal(zxPipeBashRun.phases[0].gate?.exitCode, 126);
    assert.ok(performance.now() - startPipeGuard < 3_000, "blocked pipe must abort upstream child");

    const zxSecondPipeRun = await runner.run(
      {
        cwd: workDir,
        script: `
          phase("Bad Second Pipe");
          await zx(async ({ $ }) => {
            await $\`echo hi\`.pipe\`cat\`.pipe\`sh\`;
          });
        `,
      },
      paseo
    );
    assert.equal(zxSecondPipeRun.status, "failed");
    assert.match(zxSecondPipeRun.error ?? "", /shell interpreter 'sh' is disabled/i);
    assert.equal(zxSecondPipeRun.phases[0].gate?.exitCode, 126);
  });

  it("handles files.read/write, native fetch, retry success/exhaustion/expBackoff, cd errors, and parseDurationMs boundaries", async (t) => {
    assert.equal(parseDurationMs(0), 0);
    assert.equal(parseDurationMs("1.5s"), 1500);
    assert.equal(parseDurationMs("2m"), 120_000);
    assert.throws(() => parseDurationMs(-1), /Invalid sleep\/retry duration/i);
    assert.throws(() => parseDurationMs("10h" as any), /Invalid duration string/i);

    const { workDir, runner, paseo } = createFixture(t);
    writeFileSync(join(workDir, "not-a-dir.txt"), "file", "utf-8");

    let hits = 0;
    const server = createServer((req, res) => {
      hits++;
      if (hits === 1) {
        res.statusCode = 503;
        res.end("not ready");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, path: req.url, hits }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    t.after(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    });

    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const url = `http://127.0.0.1:${addr.port}/healthz`;

    const run = await runner.run(
      {
        cwd: workDir,
        script: `
          const writtenPath = await files.write("nested/state.yaml", zx.YAML.stringify({ ready: true }));
          const rawYaml = await files.read("nested/state.yaml");
          const parsedYaml = zx.YAML.parse(rawYaml);

          const zxChecks = await zx(async ({ cd, fetch, retry, expBackoff }) => {
            const health = await retry(3, "10ms", async () => {
              const resp = await fetch(${JSON.stringify(url)});
              if (!resp.ok) throw new Error("HTTP " + resp.status);
              return await resp.json();
            });

            let exhaustedErr = "";
            let attempts = 0;
            try {
              await retry(2, expBackoff("5ms", "1ms"), () => {
                attempts++;
                throw new Error("still failing #" + attempts);
              });
            } catch (err: any) {
              exhaustedErr = err.message;
            }

            let missingDirErr = "";
            try { cd("does-not-exist"); } catch (err: any) { missingDirErr = err.message; }

            let fileAsDirErr = "";
            try { cd("not-a-dir.txt"); } catch (err: any) { fileAsDirErr = err.message; }

            return { health, attempts, exhaustedErr, missingDirErr, fileAsDirErr };
          });

          const topFetch = await (await fetch(new URL("/ping", ${JSON.stringify(url)}))).json();
          await sleep(0);
          return { writtenPath, parsedYaml, zxChecks, topFetch };
        `,
      },
      paseo
    );

    assert.equal(run.status, "completed", run.error);
    assert.equal(run.result.writtenPath, join(workDir, "nested/state.yaml"));
    assert.match(readFileSync(join(workDir, "nested/state.yaml"), "utf-8"), /ready:\s*true/);
    assert.deepEqual(run.result.parsedYaml, { ready: true });
    assert.deepEqual(run.result.zxChecks.health, { ok: true, path: "/healthz", hits: 2 });
    assert.equal(run.result.zxChecks.attempts, 2);
    assert.equal(run.result.zxChecks.exhaustedErr, "still failing #2");
    assert.match(run.result.zxChecks.missingDirErr, /does not exist/i);
    assert.match(run.result.zxChecks.fileAsDirErr, /not a directory/i);
    assert.deepEqual(run.result.topFetch, { ok: true, path: "/ping", hits: 3 });
  });

  it("deterministically aborts in-flight world.run, zx $, and sleep/retry on workflow cancellation and terminates child PIDs", async (t) => {
    const { workDir, cache, runner, paseo, onCleanup } = createFixture(t);
    const hangAndSignal =
      "require('http').get(process.argv[1]+process.pid);setTimeout(()=>{},30000)";

    // 1) In-flight world.run
    const worldBarrier = await createChildReadyBarrier(onCleanup);
    const startedWorld = runner.start(
      {
        cwd: workDir,
        script: `
          phase("Long World");
          await world.run(${JSON.stringify(process.execPath)}, [
            "-e",
            ${JSON.stringify(hangAndSignal)},
            ${JSON.stringify(worldBarrier.urlPrefix)}
          ]);
        `,
      },
      paseo
    );
    onCleanup(() => runner.cancel(startedWorld.runId));

    const worldPid = await worldBarrier.pidPromise;
    assert.equal(runner.isRunning(startedWorld.runId), true);
    const worldCancelStart = performance.now();
    await runner.cancel(startedWorld.runId);
    const worldStatus = await startedWorld.promise;
    assert.equal(worldStatus.status, "cancelled");
    assert.match(worldStatus.error ?? "", /Workflow cancelled by user/i);
    assert.equal(runner.isRunning(startedWorld.runId), false);
    assert.ok(performance.now() - worldCancelStart < 5_000, "world.run should abort promptly");
    await assertProcessDead(worldPid);

    // 2) In-flight zx $
    const zxBarrier = await createChildReadyBarrier(onCleanup);
    const startedZx = runner.start(
      {
        cwd: workDir,
        script: `
          phase("Long Zx");
          await zx(async ({ $ }) => {
            const nodeBin = ${JSON.stringify(process.execPath)};
            const code = ${JSON.stringify(hangAndSignal)};
            const url = ${JSON.stringify(zxBarrier.urlPrefix)};
            await $\`\${nodeBin} -e \${code} \${url}\`;
          });
        `,
      },
      paseo
    );
    onCleanup(() => runner.cancel(startedZx.runId));

    const zxPid = await zxBarrier.pidPromise;
    assert.equal(runner.isRunning(startedZx.runId), true);
    const zxCancelStart = performance.now();
    await runner.cancel(startedZx.runId);
    const zxStatus = await startedZx.promise;
    assert.equal(zxStatus.status, "cancelled");
    assert.match(zxStatus.error ?? "", /Workflow cancelled by user/i);
    assert.equal(runner.isRunning(startedZx.runId), false);
    assert.ok(performance.now() - zxCancelStart < 5_000, "zx $ should abort promptly");
    await assertProcessDead(zxPid);

    // 3) In-flight retry backoff sleep
    let resolveBackoffReady!: () => void;
    const backoffReady = new Promise<void>((r) => {
      resolveBackoffReady = r;
    });
    let backoffRunId = "";
    const unsubscribe = cache.subscribe((change) => {
      if (change.runId === backoffRunId && cache.getRun(backoffRunId)?.reports.length) {
        resolveBackoffReady();
      }
    });
    onCleanup(unsubscribe);

    const startedRetry = runner.start(
      {
        cwd: workDir,
        script: `
          phase("Long Retry");
          await zx(async ({ retry }) => {
            await retry(5, "30s", () => {
              report("entering-backoff");
              throw new Error("retry me");
            });
          });
        `,
      },
      paseo,
      undefined,
      (id) => {
        backoffRunId = id;
      }
    );
    onCleanup(() => runner.cancel(startedRetry.runId));

    await backoffReady;
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(runner.isRunning(startedRetry.runId), true);
    const retryCancelStart = performance.now();
    await runner.cancel(startedRetry.runId);
    const retryStatus = await startedRetry.promise;
    assert.equal(retryStatus.status, "cancelled");
    assert.match(retryStatus.error ?? "", /Workflow cancelled by user/i);
    assert.equal(runner.isRunning(startedRetry.runId), false);
    assert.ok(performance.now() - retryCancelStart < 2_000, "retry backoff should abort promptly");
  });

  it("documents scoped zx and forbids bash/shell scripts across all trigger policies", () => {
    for (const policy of ["balanced", "strict", "manual"] as const) {
      const prompt = buildWorkflowSystemPrompt(policy);
      assert.match(prompt, /zx\(async/);
      assert.match(prompt, /`bash`/i);
      assert.match(prompt, /\.sh`?\/`?\.ps1/i);
      assert.match(prompt, /multiline|heredocs/i);
      assert.match(prompt, /zero `agent\(\)\.ask\(\)`/i);
    }
  });
});
