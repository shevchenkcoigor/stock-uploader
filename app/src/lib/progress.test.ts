import { describe, expect, test } from 'vitest'
import { clampFraction, nextProgress } from './progress'

describe('clampFraction', () => {
  test('keeps 0..1 and fixes the rest', () => {
    expect([-1, 0, 0.4, 1, 2, Number.NaN, Infinity].map(clampFraction)).toEqual([0, 0, 0.4, 1, 1, 0, 0])
  })
})

describe('nextProgress', () => {
  test('moves forward', () => {
    expect(nextProgress(0.2, 0.5, false)).toBe(0.5)
  })
  test('never goes backwards within a run', () => {
    expect(nextProgress(0.5, 0.3, false)).toBe(0.5)
  })
  test('a new run may start lower', () => {
    expect(nextProgress(1, 0, true)).toBe(0)
  })
  test('clamps the incoming value', () => {
    expect(nextProgress(0, 3, false)).toBe(1)
  })
})
