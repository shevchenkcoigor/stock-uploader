// Entry of the script injected into the portal window. Rust starts a job with run() and polls state(),
// because eval_with_callback does not await promises.
import { fillSelected, type FillOptions } from './fill'

export type JobStatus = 'idle' | 'running' | 'done' | 'error'

export interface JobState {
  status: JobStatus
  steps: string[]
  error?: string
}

export interface StockPortal {
  run: (options: FillOptions) => void
  state: () => string
}

export function createPortal(doc: Document): StockPortal {
  let job: JobState = { status: 'idle', steps: [] }
  return {
    run(options) {
      if (job.status === 'running') return
      const current: JobState = { status: 'running', steps: [] }
      job = current
      fillSelected(doc, options, current.steps).then(
        () => {
          current.status = 'done'
        },
        (reason: unknown) => {
          current.status = 'error'
          current.error = reason instanceof Error ? reason.message : String(reason)
        },
      )
    },
    state: () => JSON.stringify(job),
  }
}

declare global {
  interface Window {
    __stockPortal?: StockPortal
  }
}

/** Installs the job once: a re-evaluated script must not replace a job that is running. */
export function install(target: { __stockPortal?: StockPortal }, doc: Document): void {
  target.__stockPortal ??= createPortal(doc)
}

install(window, document)
