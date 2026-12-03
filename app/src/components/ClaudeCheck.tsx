import { useEffect, useState } from 'react'
import type { ClaudeCheckResult } from '../lib/api'
import { Button } from './form'

type Outcome = { ok: boolean; text: string } | null
type Phase = 'idle' | 'checking' | 'installing'

interface Props {
  /** Saves the settings first (the path to `claude` may have changed); false stops the run. */
  beforeRun: () => Promise<boolean>
  /** `found` with the path and version, `missing` when absent; rejects on any other failure. */
  check: () => Promise<ClaudeCheckResult>
  /** Downloads and runs the installer. */
  install: () => Promise<string>
  /** Says what the installer will do. */
  installText: string
  /** Disables the buttons while another action of the same section runs. */
  locked?: boolean
  /** Reports when a check or install starts and ends running. */
  onBusyChange?: (busy: boolean) => void
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** «Проверить Claude»; the install offer appears only when the check finds nothing. */
export function ClaudeCheck({ beforeRun, check, install, installText, locked = false, onBusyChange }: Props) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [outcome, setOutcome] = useState<Outcome>(null)
  const [missing, setMissing] = useState(false)
  const [asking, setAsking] = useState(false)

  const running = phase !== 'idle'
  useEffect(() => {
    onBusyChange?.(running)
  }, [running, onBusyChange])

  const runCheck = async () => {
    setAsking(false)
    setPhase('checking')
    setOutcome(null)
    try {
      if (!(await beforeRun())) return
      const result = await check()
      setOutcome({ ok: result.kind === 'found', text: result.message })
      setMissing(result.kind === 'missing')
    } catch (reason) {
      setOutcome({ ok: false, text: messageOf(reason) })
      setMissing(false)
    } finally {
      setPhase('idle')
    }
  }

  const runInstall = async () => {
    setAsking(false)
    setPhase('installing')
    setOutcome(null)
    try {
      if (!(await beforeRun())) return
      const installed = await install()
      try {
        // the section should end up showing where claude is now
        const result = await check()
        setOutcome({ ok: result.kind === 'found', text: `${installed}\n${result.message}` })
        setMissing(result.kind === 'missing')
      } catch (reason) {
        setOutcome({ ok: false, text: `${installed}\n${messageOf(reason)}` })
        setMissing(false)
      }
    } catch (reason) {
      setOutcome({ ok: false, text: messageOf(reason) })
    } finally {
      setPhase('idle')
    }
  }

  const busy = running || locked
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <Button onClick={() => void runCheck()} disabled={busy}>
          {phase === 'checking' ? 'Проверяю…' : 'Проверить Claude'}
        </Button>
        {missing && (
          <Button onClick={() => setAsking(true)} disabled={busy}>
            {phase === 'installing' ? 'Устанавливаю…' : 'Установить Claude'}
          </Button>
        )}
      </div>
      {asking && missing && (
        <div role="group" aria-label="Установить Claude" className="flex flex-col gap-2 rounded-md bg-sunken px-3 py-2 text-sm">
          <p className="select-text">{installText}</p>
          <div className="flex gap-2">
            <Button onClick={() => void runInstall()}>Скачать и запустить</Button>
            <Button onClick={() => setAsking(false)}>Отмена</Button>
          </div>
        </div>
      )}
      {outcome && (
        <p
          role="status"
          className={`whitespace-pre-line select-text rounded-md px-3 py-2 text-sm ${
            outcome.ok ? 'bg-sunken text-success' : 'bg-sunken text-danger'
          }`}
        >
          {outcome.text}
        </p>
      )}
    </div>
  )
}
