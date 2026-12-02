const MAX = 1

/** Clamps to 0..1; a non-finite value is 0. */
export function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(MAX, Math.max(0, value))
}

/**
 * The value a progress bar shows next. Within a run it never goes backwards (a late or reordered event
 * must not make the bar jump); a new run (`reset`) starts from whatever comes in.
 */
export function nextProgress(shown: number, incoming: number, reset: boolean): number {
  const value = clampFraction(incoming)
  return reset ? value : Math.max(shown, value)
}
