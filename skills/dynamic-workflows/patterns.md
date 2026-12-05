# Dynamic Workflow Patterns

Catalogue of common multi-agent orchestration shapes in Paseo.

---

## 1. Fan-out / Fan-in over Files

Audit or analyze many files in parallel using concurrency limits and independent subagents:

```ts
phase("Find relevant source files");
const paths = await files.glob("src/**/*.ts");
log(`Found ${paths.length} files to audit`);

phase("Run parallel security audits");
const audits = await Promise.all(
  paths.map((p) =>
    agent(`auditor-${p}`).ask<AuditResult>(`Review ${p} for security vulnerabilities.`)
  )
);

const failed = audits.filter((a) => !a.passed);
report({ total: paths.length, failedCount: failed.length, failures: failed });

return failed;
```

---

## 2. Review & Confirmation Pipeline (Fresh Eyes)

A reviewer finds potential issues; an independent confirmer validates each finding from the evidence alone:

```ts
phase("Review changed files");
const changedFiles = await files.glob("src/**/*.rs");

const confirmedFindings = (
  await Promise.all(
    changedFiles.map(async (file) => {
      const review = await agent(`reviewer-${file}`).ask<CodeReview>(
        `Review ${file} for logic bugs. Return structured findings.`
      );

      return Promise.all(
        review.findings.map(async (finding, idx) => {
          const check = await agent(`confirmer-${file}-${idx}`).ask<Confirmation>(
            `Reproduce this finding from code evidence alone. Do not modify files:\n${JSON.stringify(finding)}`
          );

          const item = { ...finding, verified: check.reproduced };
          report(item);
          return item;
        })
      );
    })
  )
).flat();

await artifact.markdown(
  "findings-summary",
  `# Findings\n\n${JSON.stringify(confirmedFindings, null, 2)}`
);

return confirmedFindings;
```

---

## 3. Worktree-Isolated Parallel Feature Implementation

Parallel workers implementing different modules simultaneously in isolated Git worktrees without collision:

```ts
const modules = ["auth", "billing", "notifications"];

phase("Implement modules concurrently in worktrees");
const branches = await Promise.all(
  modules.map(async (mod) => {
    const worker = agent(`worker-${mod}`, {
      provider: "codex/gpt-5.4",
      isolation: "worktree", // Clean git worktree per agent
    });

    const result = await worker.ask<BuildResult>(`Implement ${mod} module based on specifications.`);
    return { module: mod, status: result.status };
  })
);

phase("Run project integration test suite");
const suite = await world.run("pnpm", ["test"]);
return { modules: branches, integrationPassed: suite.exitCode === 0 };
```

---

## 4. Isolated Scoped `zx()` Verification (No Bash / No Escaping Hell)

Use scoped `zx()` blocks whenever a multi-agent workflow needs short CLI inspection, YAML/JSON parsing, stdin piping, or HTTP readiness checks without shell scripts or shared `cwd` pollution:

```ts
phase("Inspect branch and manifest");
const meta = await zx(async ({ $, cd, YAML, fs }) => {
  cd("deploy");
  const branch = (await $`git branch --show-current`).stdout.trim();
  const manifest = YAML.parse(await fs.readFile("service.yaml", "utf-8"));
  return { branch, serviceName: manifest.metadata.name };
});

phase("Apply dry-run gate and verify health");
const check = await zx(async ({ $, fetch, retry }) => {
  const dryRun = await $({
    input: zx.YAML.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: meta.serviceName } }),
    nothrow: true,
  })`kubectl apply --dry-run=server -f -`;
  if (dryRun.exitCode !== 0) {
    return { ok: false, stderr: dryRun.stderr };
  }
  const health = await retry(3, "500ms", async () => {
    const res = await fetch("http://127.0.0.1:8080/healthz");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  });
  return { ok: true, health };
});

return { meta, check };
```
