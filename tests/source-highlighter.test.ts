import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TokensResult } from "shiki/core";
import { highlightWorkflowSource } from "../client/source-highlighter.ts";

function tokenText(result: TokensResult): string {
  return result.tokens
    .map((line) => line.map((token) => token.content).join(""))
    .join("\n");
}

function colorFor(result: TokensResult, text: string): string {
  const token = result.tokens.flat().find((item) => item.content.includes(text));
  assert.ok(token?.color, `Expected a colored token containing ${text}`);
  return token.color;
}

describe("highlightWorkflowSource", () => {
  it("shares cold initialization while keeping concurrent themes and source isolated", async () => {
    const darkSource = 'const label = "dark";';
    const lightSource = 'const label = "light";';
    const [dark, light] = await Promise.all([
      highlightWorkflowSource(darkSource, "github-dark"),
      highlightWorkflowSource(lightSource, "github-light"),
    ]);

    assert.equal(tokenText(dark), darkSource);
    assert.equal(tokenText(light), lightSource);
    assert.equal(dark.themeName, "github-dark");
    assert.equal(light.themeName, "github-light");
    assert.notEqual(colorFor(dark, "const"), colorFor(light, "const"));
  });

  for (const theme of ["github-dark", "github-light"] as const) {
    it(`distinguishes TypeScript keywords, strings, and comments with ${theme}`, async () => {
      const result = await highlightWorkflowSource(
        'const greeting: string = "hello"; // comment',
        theme
      );

      const colors = ["const", "hello", "// comment"].map((text) =>
        colorFor(result, text)
      );
      assert.equal(new Set(colors).size, 3);
    });
  }

  it("preserves indentation, blank lines, and trailing newlines", async () => {
    const source = '\n\tconst value = "hello";\n\n  return value;\n\n';
    const result = await highlightWorkflowSource(source, "github-dark");

    assert.equal(tokenText(result), source);
  });

  it("returns literal token text without executing source or generating HTML", async () => {
    const source = [
      'throw new Error("Source must not execute");',
      'const html = "<script>alert(1)</script><img src=x>";',
    ].join("\n");
    const result = await highlightWorkflowSource(source, "github-light");

    assert.equal(tokenText(result), source);
  });
});
