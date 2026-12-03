// Entry of the script injected into the portal window. Rust starts a job with run() and polls state(),
// because eval_with_callback does not await promises.
import { DEFAULT_TIMING, fillSelected, type FillOptions } from './fill'
import { throwIfCancelled, type CancelFlag } from './wait'
import type { ModifierMemory, NameCache } from './select'

export type JobStatus = 'idle' | 'running' | 'done' | 'error'

export interface JobState {
  /** The job this state describes; empty before the first one. */
  jobId: string
  status: JobStatus
  steps: string[]
  /** Wanted files that were not on the page (only with skipMissing). */
  skipped: string[]
  error?: string
}

/** Raise when the contract with Rust changes: a page holding an older object gets it replaced. */
export const PORTAL_VERSION = 5

export interface StockPortal {
  readonly version: number
  run: (options: FillOptions) => void
  state: () => string
  /** Stops the running job at its next step; it ends with status error and «отменено». */
  cancel: () => void
}

const idleJob = (): JobState => ({ jobId: '', status: 'idle', steps: [], skipped: [] })

export function createPortal(doc: Document): StockPortal {
  let job: JobState = idleJob()
  let cancel: CancelFlag = { cancelled: false }
  // resolves when the latest job has really stopped, so a new one never overlaps it
  let ended: Promise<void> = Promise.resolve()
  // names found by probing live as long as this page does: groups of one run do not probe again
  const names: NameCache = new Map()
  const modifiers: ModifierMemory = {}
  return {
    version: PORTAL_VERSION,
    run(options) {
      // a job still running is cancelled and waited for: its clicks must not mix with the new job's
      cancel.cancelled = true
      const flag: CancelFlag = { cancelled: false }
      cancel = flag
      const current: JobState = { jobId: options.jobId, status: 'running', steps: [], skipped: [] }
      job = current
      const previous = ended
      ended = (async () => {
        await previous
        try {
          throwIfCancelled(flag)
          await fillSelected(doc, options, current.steps, { ...DEFAULT_TIMING, cancel: flag }, names, modifiers, current.skipped)
          current.status = 'done'
        } catch (reason) {
          current.status = 'error'
          current.error = reason instanceof Error ? reason.message : String(reason)
        }
      })()
    },
    state: () => JSON.stringify(job),
    cancel() {
      if (job.status === 'running') cancel.cancelled = true
    },
  }
}

declare global {
  interface Window {
    __stockPortal?: StockPortal
  }
}

function isRunning(portal: StockPortal): boolean {
  try {
    return (JSON.parse(portal.state()) as { status?: string }).status === 'running'
  } catch {
    return false // an object that cannot report its state is not a running job we could protect
  }
}

/**
 * Installs the portal object. A re-evaluated script keeps a running job of the same version, but replaces
 * an older or unversioned object (it would not understand jobId or cancel) as soon as that is not running.
 */
export function install(target: { __stockPortal?: StockPortal }, doc: Document): void {
  const existing = target.__stockPortal
  if (existing && existing.version === PORTAL_VERSION) return
  if (existing && isRunning(existing)) return
  target.__stockPortal = createPortal(doc)
}

install(window, document)
