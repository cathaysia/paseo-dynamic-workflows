import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { WorkflowRunInput } from "../shared/types.ts";

export async function readWorkflowSource(
  input: WorkflowRunInput | null
): Promise<{ source: string; path?: string } | null> {
  if (!input) return null;

  const source = input.path
    ? await readFile(resolve(input.cwd, input.path), "utf-8")
    : input.script;

  if (!source?.trim()) return null;
  return input.path ? { source, path: input.path } : { source };
}
