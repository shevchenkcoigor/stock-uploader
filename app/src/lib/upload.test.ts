import { describe, expect, test } from 'vitest'
import type { PrepareReport, QueueFile } from './api'
import { errorsWord, prepareTrouble, progressText, rowsFromQueue, sortedRows, selectionState, skippedText, stillUploaded, summaryText, totalsOf, uploadHint } from './upload'

const file = (filename: string, status: string, size = 100, error: string | null = null): QueueFile => ({
  path: `/r/${filename}`,
  filename,
  status,
  size,
  error,
})

describe('upload queue', () => {
  const files = [file('a.jpg', 'uploaded'), file('b.jpg', 'pending', 100, 'Permission denied'), file('c.jpg', 'pending'), file('d.jpg', 'pending')]

  test('marks done, failed and queued files while idle', () => {
    expect(rowsFromQueue(files, false, null).map((row) => row.state)).toEqual(['done', 'failed', 'queued', 'queued'])
  })

  test('shows the file on the wire as uploading, even when it failed before', () => {
    const rows = rowsFromQueue(files, true, { file: 'b.jpg', sent: 25, size: 100 })
    expect(rows.map((row) => row.state)).toEqual(['done', 'uploading', 'queued', 'queued'])
    expect(rows[1].progress).toBe(0.25)
  })

  test('before the first progress event the first unfinished file is uploading', () => {
    expect(rowsFromQueue(files, true, null)[1].state).toBe('uploading')
  })

  test('totals and texts', () => {
    const rows = rowsFromQueue(files, true, { file: 'c.jpg', sent: 50, size: 100 })
    const totals = totalsOf(rows)
    expect(totals).toMatchObject({ total: 4, done: 1, failed: 1, sentBytes: 150, totalBytes: 400 })
    expect(summaryText(totals)).toBe('1 из 4 загружено · 1 ошибка')
    expect(progressText(totals)).toMatch(/^38% · /)
  })

  test('sorts by status with problems first, and by name', () => {
    const rows = rowsFromQueue(files, false, null)
    expect(sortedRows(rows, 'status', false).map((row) => row.filename)).toEqual(['b.jpg', 'c.jpg', 'd.jpg', 'a.jpg'])
    expect(sortedRows(rows, 'name', true).map((row) => row.filename)).toEqual(['d.jpg', 'c.jpg', 'b.jpg', 'a.jpg'])
  })

  test('Russian plural of "error"', () => {
    expect([1, 2, 5, 11, 12, 21, 24].map(errorsWord)).toEqual(['ошибка', 'ошибки', 'ошибок', 'ошибок', 'ошибок', 'ошибка', 'ошибки'])
  })

  test('submitted files are shown as done but are not counted as waiting to be submitted', () => {
    const rows = rowsFromQueue([file('a.jpg', 'uploaded'), file('b.jpg', 'submitted'), file('c.jpg', 'pending')], false, null)
    expect(rows.map((row) => row.state)).toEqual(['done', 'submitted', 'queued'])
    expect(totalsOf(rows)).toMatchObject({ total: 3, done: 2, uploaded: 1 })
  })

  test('filled files are done on SFTP, shown as filled and not counted as awaiting the fill', () => {
    const rows = rowsFromQueue([file('a.jpg', 'uploaded'), file('b.jpg', 'filled'), file('c.jpg', 'pending')], false, null)
    expect(rows.map((row) => row.state)).toEqual(['done', 'filled', 'queued'])
    expect(rows[1].progress).toBe(1)
    expect(totalsOf(rows)).toMatchObject({ total: 3, done: 2, uploaded: 1 })
  })

  test('the upload hint says how many go out and how many are skipped', () => {
    expect(uploadHint(totalsOf(rowsFromQueue(files, false, null)))).toBe('Будет загружено: 3. Уже на SFTP, не загружаются повторно: 1')
    expect(uploadHint(totalsOf(rowsFromQueue([file('a.jpg', 'uploaded')], false, null)))).toBe('Все файлы уже на SFTP: загружать нечего')
    expect(uploadHint(totalsOf([]))).toBe('Нет файлов для загрузки')
  })
})

describe('prepare trouble', () => {
  const report = (over: Partial<PrepareReport> = {}): PrepareReport => ({
    total: 3,
    prepared: 3,
    current: 0,
    problems: [],
    failed: [],
    stopped: false,
    ...over,
  })

  test('is empty when every copy is ready', () => {
    expect(prepareTrouble(report())).toBe('')
  })

  test('names the first problems and counts the rest', () => {
    const problems = ['a.jpg: no keywords', 'b.jpg: empty title', 'c.jpg: no keywords', 'd.jpg: no keywords', 'e.jpg: no keywords']
    const text = prepareTrouble(report({ problems, prepared: 0 }))
    expect(text).toContain('a.jpg: no keywords')
    expect(text).toContain('c.jpg: no keywords')
    expect(text).not.toContain('d.jpg')
    expect(text).toContain('ещё 2')
  })

  test('reports files whose copy could not be written', () => {
    const text = prepareTrouble(report({ prepared: 2, failed: ['b.jpg: не читается как JPEG'] }))
    expect(text).toContain('b.jpg')
    expect(text).toContain('1')
  })

  test('says so when preparation was paused', () => {
    expect(prepareTrouble(report({ stopped: true, prepared: 1 }))).toContain('приостановлена')
  })
})

describe('skippedText and stillUploaded', () => {
  test('counts the skipped files and is empty for none', () => {
    expect(skippedText([])).toBe('')
    expect(skippedText(['a.jpg', 'b.jpg'])).toBe('Пропущено в портале: 2')
  })

  test('keeps only selected names that are still uploaded, in list order', () => {
    expect(stillUploaded(new Set(['b.jpg', 'gone.jpg', 'a.jpg']), ['a.jpg', 'b.jpg', 'c.jpg'])).toEqual(['a.jpg', 'b.jpg'])
  })
})

describe('selectionState', () => {
  test('none, some and all ticked', () => {
    expect(selectionState(0, 0)).toBe('none')
    expect(selectionState(0, 3)).toBe('none')
    expect(selectionState(1, 3)).toBe('some')
    expect(selectionState(3, 3)).toBe('all')
  })
})
