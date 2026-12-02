// Polling helpers shared by the selection and the fill. The deadline is wall-clock, so a stalled main thread
// (GC, a busy page) can use it up while the page's own pending updates are still queued behind our timer.
// Hence a last look after one more trip through the event loop, which lets the already due updates run first.

/** Set by whoever wants a running job to stop; checked between every step and on every poll. */
export interface CancelFlag {
  cancelled: boolean
}

export const CANCELLED_TEXT = 'отменено'

export function throwIfCancelled(cancel?: CancelFlag): void {
  if (cancel?.cancelled) throw new Error(CANCELLED_TEXT)
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The first truthy result of `find`, or null once the timeout has passed and a final look found nothing. */
export async function waitFor<T>(find: () => T | null | undefined | false, timeoutMs: number, pollMs: number, cancel?: CancelFlag): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    throwIfCancelled(cancel)
    const found = find()
    if (found) return found
    if (Date.now() >= deadline) {
      await sleep(0)
      throwIfCancelled(cancel)
      return find() || null
    }
    await sleep(pollMs)
  }
}
