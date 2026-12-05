// React Native's ambient globals in the shared tsconfig can shadow Node's
// setTimeout return type with `number`, so guard `.unref()` explicitly.
export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const candidate = timer as unknown as { unref?: () => void };
  candidate.unref?.();
}
