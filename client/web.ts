import { Linking, Platform } from "react-native";
import firaCodeFont from "@fontsource/fira-code/files/fira-code-latin-400-normal.woff2" with { type: "bytes" };

// Exact Paseo StatusRing timing & opacity constants.
export const STATUS_RING_PERIOD_MS = 900;
export const STATUS_RING_STEPS = 27;
export const STATUS_RING_STEP_MS = STATUS_RING_PERIOD_MS / STATUS_RING_STEPS;
export const STATUS_RING_TRACK_OPACITY = 0.3;
export const STATUS_RING_HEAD_OPACITY = 0.9;

const TIMELINE_ORIGIN_MS = 0;

interface WebAnimationKeyframe {
  transform: string;
  easing?: string;
}

interface WebAnimationLike {
  readonly playState?: string;
  startTime: number | null;
  cancel(): void;
}

interface WebAnimatableElement {
  animate(
    keyframes: readonly WebAnimationKeyframe[],
    options: { duration: number; iterations: number }
  ): WebAnimationLike;
}

interface IntersectionObserverEntryLike {
  readonly isIntersecting: boolean;
}

interface IntersectionObserverLike {
  observe(target: unknown): void;
  disconnect(): void;
}

type IntersectionObserverCtorLike = new (
  callback: (entries: readonly IntersectionObserverEntryLike[]) => void
) => IntersectionObserverLike;

interface DocumentVisibilityLike {
  readonly visibilityState?: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

const WEB_RING_KEYFRAMES: readonly WebAnimationKeyframe[] = [
  { transform: "rotate(0deg)", easing: `steps(${STATUS_RING_STEPS})` },
  { transform: "rotate(360deg)" },
];

// This plugin typechecks without the DOM library. Declare only what this module uses.
declare const window: {
  open(url: string, target: string, features: string): unknown;
};

function isWebAnimatableElement(value: unknown): value is WebAnimatableElement {
  return (
    typeof value === "object" &&
    value !== null &&
    "animate" in value &&
    typeof (value as { animate?: unknown }).animate === "function"
  );
}

export async function openExternal(url: string): Promise<void> {
  if (Platform.OS === "web") {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await Linking.openURL(url);
}

interface WorkflowFontFace {
  load(): Promise<WorkflowFontFace>;
}

type WorkflowFontFaceConstructor = new (
  family: string,
  source: string | Uint8Array,
  descriptors: { weight: string; display: "swap" }
) => WorkflowFontFace;

let workflowSourceFontPromise: Promise<void> | undefined;

export async function loadWorkflowSourceFont(): Promise<void> {
  if (Platform.OS !== "web") return;

  const g = globalThis as unknown as {
    FontFace?: WorkflowFontFaceConstructor;
    document?: { fonts?: { add(font: WorkflowFontFace): unknown } };
  };
  const FontFace = g.FontFace;
  const fontSet = g.document?.fonts;
  if (!FontFace || !fontSet) {
    throw new Error("Custom fonts are unavailable on this client.");
  }

  workflowSourceFontPromise ??= (async () => {
    // Paseo embeds byte imports in its JavaScript bundle; Vite serves an asset URL.
    const face = await new FontFace(
      "Workflow Fira Code",
      typeof firaCodeFont === "string" ? `url(${firaCodeFont})` : firaCodeFont,
      { weight: "400", display: "swap" }
    ).load();
    fontSet.add(face);
  })().catch((error: unknown) => {
    workflowSourceFontPromise = undefined;
    throw error;
  });

  await workflowSourceFontPromise;
}

/**
 * Drives a Web StatusRing via the Web Animations API synced to the document
 * timeline origin (`startTime = 0`) and pauses/resumes across Paseo's
 * RetainedPanel visibility transitions. Returns a no-op on native platforms.
 */
export function attachWebStatusRingAnimation(
  rotator: unknown,
  observedTarget: unknown = rotator
): () => void {
  if (Platform.OS !== "web" || !isWebAnimatableElement(rotator)) {
    return () => {};
  }

  const g = globalThis as unknown as {
    IntersectionObserver?: IntersectionObserverCtorLike;
    document?: DocumentVisibilityLike;
  };
  const doc =
    g.document &&
    typeof g.document.addEventListener === "function" &&
    typeof g.document.removeEventListener === "function"
      ? g.document
      : undefined;

  let disposed = false;
  let animation: WebAnimationLike | null = null;
  let isIntersecting = true;
  let isDocumentVisible = doc?.visibilityState !== "hidden";

  const stop = () => {
    if (!animation) return;
    animation.cancel();
    animation = null;
  };

  const start = () => {
    if (disposed || !isIntersecting || !isDocumentVisible) return;
    if (
      animation &&
      (animation.playState === undefined || animation.playState === "running")
    ) {
      return;
    }
    animation?.cancel();
    const next = rotator.animate(WEB_RING_KEYFRAMES, {
      duration: STATUS_RING_PERIOD_MS,
      iterations: Number.POSITIVE_INFINITY,
    });
    try {
      next.startTime = TIMELINE_ORIGIN_MS;
    } catch {
      // Ignore partial Web Animations implementations with read-only startTime.
    }
    animation = next;
  };

  const sync = () => {
    if (disposed || !isIntersecting || !isDocumentVisible) {
      stop();
    } else {
      start();
    }
  };

  let observer: IntersectionObserverLike | null = null;
  if (typeof g.IntersectionObserver === "function") {
    try {
      observer = new g.IntersectionObserver((entries) => {
        if (disposed || entries.length === 0) return;
        isIntersecting = entries[entries.length - 1].isIntersecting;
        sync();
      });
      observer.observe(observedTarget);
    } catch {
      observer = null;
    }
  }

  const handleVisibilityChange = () => {
    if (disposed) return;
    isDocumentVisible = doc?.visibilityState !== "hidden";
    sync();
  };
  doc?.addEventListener("visibilitychange", handleVisibilityChange);

  sync();

  return () => {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    observer = null;
    doc?.removeEventListener("visibilitychange", handleVisibilityChange);
    stop();
  };
}
