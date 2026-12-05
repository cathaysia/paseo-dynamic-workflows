import {
  createHighlighterCore,
  type HighlighterCore,
  type TokensResult,
} from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import typescript from "shiki/langs/typescript.mjs";
import githubDark from "shiki/themes/github-dark.mjs";
import githubLight from "shiki/themes/github-light.mjs";

let highlighterPromise: Promise<HighlighterCore> | undefined;

export async function highlightWorkflowSource(
  source: string,
  theme: "github-dark" | "github-light"
): Promise<TokensResult> {
  highlighterPromise ??= createHighlighterCore({
    langs: [typescript],
    themes: [githubDark, githubLight],
    engine: createJavaScriptRegexEngine({ target: "ES2018" }),
  }).catch((error: unknown) => {
    highlighterPromise = undefined;
    throw error;
  });

  const highlighter = await highlighterPromise;
  return highlighter.codeToTokens(source, { lang: "typescript", theme });
}
