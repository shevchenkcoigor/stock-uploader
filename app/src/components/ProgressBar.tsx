import { useEffect, useRef, useState } from 'react'
import { clampFraction, nextProgress } from '../lib/progress'

const PERCENT = 100

interface Props {
  /** 0..1; null while the total is unknown. */
  fraction: number | null
  label?: string
  /** A change starts a new run: only then may the bar move backwards. */
  runKey?: string | number | boolean
  /** Pulsing stripe for an unknown total. */
  indeterminate?: boolean
  className?: string
}

/**
 * The one progress bar of the app. The width eases to the new value (no motion with prefers-reduced-motion),
 * a burst of updates is coalesced into one per animation frame, and within a run the value never decreases.
 */
export function ProgressBar({ fraction, label, runKey = 0, indeterminate = false, className = '' }: Props) {
  const target = fraction === null ? null : clampFraction(fraction)
  const [shown, setShown] = useState(target ?? 0)
  const last = useRef({ key: runKey, value: shown })
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const next = nextProgress(last.current.value, target ?? 0, last.current.key !== runKey)
      last.current = { key: runKey, value: next }
      setShown(next)
    })
    // a newer value before the frame replaces this one
    return () => cancelAnimationFrame(frame)
  }, [target, runKey])
  const pulsing = indeterminate && target === null
  return (
    <div
      className={`h-2 overflow-hidden rounded-full bg-sunken ${className}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={PERCENT}
      aria-valuenow={pulsing ? undefined : Math.round(shown * PERCENT)}
    >
      <div
        data-testid="progress-fill"
        className={`h-full rounded-full bg-accent transition-[width] duration-200 ease-out motion-reduce:transition-none ${pulsing ? 'animate-pulse motion-reduce:animate-none' : ''}`}
        style={{ width: pulsing ? '33%' : `${shown * PERCENT}%` }}
      />
    </div>
  )
}
