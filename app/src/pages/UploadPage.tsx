import { listen } from '@tauri-apps/api/event'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { Pager } from '../components/Pager'
import { PortalPanel } from '../components/PortalPanel'
import { ProgressBar } from '../components/ProgressBar'
import { openFile, useFileMenu } from '../components/useFileMenu'
import { Thumb } from '../components/Thumb'
import {
  uploadApi,
  type PortalGroupEvent,
  type PrepareProgress,
  type QueueFile,
  type UploadProgress,
  type UploadReport,
} from '../lib/api'
import { formatSize } from '../lib/describe'
import { DATA_CHANGED_EVENT } from '../lib/events'
import { withHostKeyConsent, type Attempt } from '../lib/hostKey'
import { MIN_TABLE_HEIGHT, clampPanelHeight, defaultPanelHeight } from '../lib/portalBounds'
import { collapseIssues, hasRealErrors, issuesSummary, needsLogin, portalReason, type FillIssue } from '../lib/portalError'
import {
  STATE_VIEWS,
  fractionOf,
  prepareTrouble,
  progressText,
  rowsFromQueue,
  selectionState,
  skippedText,
  sortedRows,
  stillUploaded,
  summaryText,
  totalsOf,
  uploadHint,
  type Current,
  type UploadSort,
} from '../lib/upload'
import type { PageProps } from './pages'

const PAGE_SIZE = 20
const THUMB_SIDE = 40
const ROW_PADDING = 12
const KEYCHAIN_NOTICE =
  'Подключаюсь к SFTP. Сейчас macOS может попросить пароль от Mac: так приложение получает сохранённый SFTP-пароль. Выберите «Всегда разрешать».'
const COLUMNS: ReadonlyArray<{ field: UploadSort; title: string; width?: string }> = [
  { field: 'name', title: 'Файл' },
  { field: 'size', title: 'Размер', width: '100px' },
  { field: 'progress', title: 'Прогресс', width: '240px' },
  { field: 'status', title: 'Статус', width: '150px' },
]
const secondary =
  'h-8 rounded-md border border-line-strong bg-surface px-3 text-sm outline-none hover:bg-sunken focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50'

const SKIPPED_HINT = 'Нет в портале (отправлены на проверку или ещё не появились)'

/** How long the portal fill waits for the uploaded files to appear in the portal. */
export const PORTAL_WAIT_MINUTES = 30

type FileFill = { status: PortalGroupEvent['status']; error?: string | null; skipped: boolean }

/** Applies a group's status to each of its files, returning a new map. */
function withGroup(now: Map<string, FileFill>, group: Pick<PortalGroupEvent, 'files' | 'status' | 'error' | 'skipped'>): Map<string, FileFill> {
  const next = new Map(now)
  const skipped = new Set(group.skipped ?? [])
  for (const file of group.files) next.set(file, { status: group.status, error: group.error, skipped: skipped.has(file) })
  return next
}

/** Icon plus a short label for the file's portal fill; nothing when the file was not part of a fill. */
function FillMark({ state }: { state: FileFill | undefined }) {
  if (!state) return null
  let icon: ReactNode
  let text: string
  let tone = 'text-ink-muted'
  let hint: string
  if (state.status === 'running') {
    text = 'заполняется…'
    hint = 'Заполняется в портале'
    icon = (
      <span
        role="status"
        aria-label="Заполняется в портале"
        className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-line-strong border-t-accent"
      />
    )
  } else if (state.status === 'waiting') {
    text = 'ждёт, нет в портале'
    hint = 'Файлов пока нет в портале, группа будет заполнена позже'
    icon = (
      <span role="img" aria-label="Ждёт файлы в портале" className="shrink-0">
        …
      </span>
    )
  } else if (state.status === 'done' && state.skipped) {
    text = 'нет в портале'
    hint = SKIPPED_HINT
    icon = (
      <span role="img" aria-label="Нет в портале, пропущен" className="shrink-0">
        –
      </span>
    )
  } else if (state.status === 'done') {
    text = 'заполнен'
    hint = 'Заполнено в портале'
    tone = 'text-success'
    icon = (
      <span role="img" aria-label="Заполнено в портале" className="shrink-0">
        ✓
      </span>
    )
  } else {
    const reason = portalReason(state.error, PORTAL_WAIT_MINUTES)
    text = reason.text
    hint = reason.full || 'Ошибка'
    if (reason.kind === 'error') {
      tone = 'text-danger'
      icon = (
        <span role="img" aria-label="Ошибка заполнения" className="shrink-0">
          ✗
        </span>
      )
    } else {
      icon = (
        <span role="img" aria-label={reason.kind === 'cancelled' ? 'Заполнение отменено' : 'Не проверено'} className="shrink-0">
          –
        </span>
      )
    }
  }
  return (
    <span title={hint} className={`inline-flex min-w-0 items-center gap-1.5 ${tone}`}>
      {icon}
      <span className="truncate">{text}</span>
    </span>
  )
}

export function UploadPage({ active }: PageProps) {
  const [files, setFiles] = useState<QueueFile[]>([])
  const [running, setRunning] = useState(false)
  // a run waits for the answer about the server's key: nothing is on the wire and there is nothing to pause
  const [askingKey, setAskingKey] = useState(false)
  // every command of a run starts unpaused, so the page remembers a pause pressed between two of them
  const pauseRequested = useRef(false)
  const [current, setCurrent] = useState<Current | null>(null)
  const [doneCount, setDoneCount] = useState(0)
  const [sort, setSort] = useState<{ field: UploadSort; descending: boolean }>({ field: 'status', descending: false })
  const [page, setPage] = useState(0)
  const [fill, setFill] = useState({ generativeAi: true, fictional: true })
  const [waitStatus, setWaitStatus] = useState('')
  const [filling, setFilling] = useState(false)
  // portal fill state per file (flat SFTP name): spinner, tick or cross
  const [fileFill, setFileFill] = useState<Map<string, FileFill>>(new Map())
  const [fillErrors, setFillErrors] = useState<FillIssue[]>([])
  const [errorsOpen, setErrorsOpen] = useState(false)
  // a new run lets the bars start from zero again; within a run they never go back
  const [runId, setRunId] = useState(0)
  // uploaded files ticked in the list, to be marked submitted one by one
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [fillEmpty, setFillEmpty] = useState(false)
  // what the last run was for: how many uploaded files and which, so the counter drops when the list changes
  const [fillRun, setFillRun] = useState<{ total: number; signature: string } | null>(null)
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null)

  // the portal is shown inside the window, under the table; it is only on screen while this page is
  const [portalShown, setPortalShown] = useState(false)
  // the panel sinks before it is taken off the page
  const [portalClosing, setPortalClosing] = useState(false)
  const [panelHeight, setPanelHeight] = useState(0)
  const sectionRef = useRef<HTMLElement>(null)
  // the card's own content (everything but the table) when the panel was opened: the card never gets smaller
  // than it plus the table and panel minimums, so the page scrolls only when the window is that small
  const [chrome, setChrome] = useState(0)
  // from the toggle row down to the card's end, for the panel's largest height
  const [below, setBelow] = useState(0)
  const pageRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLDivElement>(null)
  const toggleRowRef = useRef<HTMLDivElement>(null)
  // the backend could not embed the portal and opened a window: the button then focuses that window
  const portalInWindow = useRef(false)
  // the panel is on screen now, for the end of a fill that opened it (state in a closure would be old)
  const portalShownNow = useRef(false)
  // the panel could not open during this fill, so the backend finds no portal
  const panelFailed = useRef(false)
  useEffect(() => {
    portalShownNow.current = portalShown
  }, [portalShown])

  const say = useCallback((text: string, error = false) => setNotice({ text, error }), [])

  const loadQueue = useCallback(() => {
    uploadApi
      .queue()
      .then(setFiles)
      .catch((reason) => say(String(reason), true))
  }, [say])

  useEffect(() => {
    loadQueue()
    window.addEventListener(DATA_CHANGED_EVENT, loadQueue)
    return () => window.removeEventListener(DATA_CHANGED_EVENT, loadQueue)
  }, [loadQueue])
  useEffect(() => {
    if (active && !running) loadQueue()
  }, [active, running, loadQueue])
  useEffect(() => {
    const unlisten = listen<PortalGroupEvent>('portal-group', ({ payload }) => {
      setFileFill((now) => withGroup(now, payload))
    })
    return () => void unlisten.then((stop) => stop())
  }, [])

  useEffect(() => {
    const unlisten = listen<string>('portal-wait', ({ payload }) => setWaitStatus(payload))
    return () => void unlisten.then((stop) => stop())
  }, [])

  // the queue follows every finished file of a run
  useEffect(loadQueue, [loadQueue, doneCount])

  useEffect(() => {
    const unlisten = listen<UploadProgress>('upload-progress', ({ payload }) => {
      setCurrent({ file: payload.file, sent: payload.sent, size: payload.size })
      setDoneCount(payload.done)
      say(payload.message, payload.message.startsWith('FAILED'))
    })
    return () => void unlisten.then((stop) => stop())
  }, [say])

  useEffect(() => {
    const unlisten = listen<PrepareProgress>('prepare-progress', ({ payload }) => {
      if (payload.file) say(`Готовлю ${payload.file}: ${payload.done + 1} из ${payload.total}`)
    })
    return () => void unlisten.then((stop) => stop())
  }, [say])

  // the copies with the title and keywords embedded are made first (a no-op when they are current), then sent
  const run = async () => {
    if (running) return
    pauseRequested.current = false
    setRunning(true)
    setRunId((id) => id + 1)
    setCurrent(null)
    try {
      say('Готовлю файлы: вшиваю название и ключевые слова…')
      const trouble = prepareTrouble(await uploadApi.prepare())
      if (trouble) {
        say(trouble, true)
        return
      }
      const outcome = await withHostKeyConsent(async (): Promise<Attempt<UploadReport>> => {
        say(KEYCHAIN_NOTICE)
        const report = await uploadApi.start()
        return report.hostKey ? { prompt: report.hostKey } : { value: report }
      }, { onAsking: setAskingKey, isPaused: () => pauseRequested.current })
      if ('refused' in outcome) {
        say(outcome.refused, outcome.error)
        return
      }
      const report = outcome.value
      if (report.blocked) {
        say(report.blocked, true)
      } else if (report.error) {
        say(`Не удалось загрузить: ${report.error}. Файлы остались в очереди: проверьте SFTP в «Настройках».`, true)
      } else {
        const failed = report.failed.length
        const parts = [`Загружено: ${report.uploaded} из ${report.total}, ошибок: ${failed}`]
        if (report.stopped) parts.push('приостановлено')
        say(parts.join(' · '), failed > 0)
      }
    } catch (reason) {
      say(`ОШИБКА: ${reason}`, true)
    } finally {
      setRunning(false)
      setCurrent(null)
      window.dispatchEvent(new Event(DATA_CHANGED_EVENT))
    }
  }

  // the portal fill takes `uploaded` files only; «mark submitted» also takes the `filled` ones
  const uploadedNames = useMemo(() => files.filter((file) => file.status === 'uploaded').map((file) => file.filename), [files])
  const markableNames = useMemo(
    () => files.filter((file) => file.status === 'uploaded' || file.status === 'filled').map((file) => file.filename),
    [files],
  )
  const markableSet = useMemo(() => new Set(markableNames), [markableNames])
  // a saved fill turns files `filled`, so the counter follows the whole list of markable files
  const uploadedSignature = markableNames.join('\n')
  const filledCount = useMemo(
    () => Array.from(fileFill.values()).filter((state) => state.status === 'done' && !state.skipped).length,
    [fileFill],
  )
  const skippedNames = useMemo(() => Array.from(fileFill, ([name, state]) => (state.skipped ? name : '')).filter(Boolean), [fileFill])
  const chosen = useMemo(() => stillUploaded(selected, markableNames), [selected, markableNames])
  const fillLabel =
    fillRun && (filling || fillRun.signature === uploadedSignature)
      ? `Заполнено ${filledCount} из ${fillRun.total}`
      : 'Заполнить'

  // the backend fills in the visible portal; a closed panel is opened for the fill and closed after it, unless the
  // portal asks for a sign-in (then it stays open for it). This only asks for it and shows what came back
  const fillPortal = async () => {
    // a panel that is sinking counts as closed: it is kept and used, and closed again after the fill
    const openedHere = !portalShown || portalClosing
    panelFailed.current = false
    if (portalShown && portalClosing) {
      setPortalClosing(false)
    } else if (!portalShown) {
      portalInWindow.current = false
      showPanel()
    }
    let signIn = false
    setFilling(true)
    setFillRun({ total: uploadedNames.length, signature: uploadedSignature })
    setFileFill(new Map())
    setFillErrors([])
    setErrorsOpen(false)
    setFillEmpty(false)
    setWaitStatus('')
    try {
      const groups = await uploadApi.fillPortalUploaded({ ...fill, save: true, fictional: fill.generativeAi && fill.fictional, waitMinutes: PORTAL_WAIT_MINUTES })
      // the final result settles every file, also when an event was missed
      setFileFill((now) => groups.reduce((acc, group) => withGroup(acc, group), now))
      const issues = groups.filter((group) => group.status === 'error').map(({ category, contentType, error }) => ({ category, contentType, error }))
      signIn = needsLogin(issues)
      setFillErrors(issues)
      setFillEmpty(groups.length === 0)
    } catch (reason) {
      const hint = panelFailed.current ? ' (панель портала не открылась)' : ''
      setFillErrors([{ category: '', contentType: 'photo', error: `${String(reason)}${hint}` }])
    } finally {
      if (openedHere && !signIn && portalShownNow.current) setPortalClosing(true)
      setFilling(false)
      setWaitStatus('')
      // saved groups turned their files `filled`: reload the queue (the listener) and the other pages
      window.dispatchEvent(new Event(DATA_CHANGED_EVENT))
    }
  }

  // the height the panel really has now (CSS may have shrunk it) and the page's visible height
  const panelNow = (bar: HTMLElement) => bar.nextElementSibling?.getBoundingClientRect().height ?? panelHeight
  const visibleHeight = () => pageRef.current?.clientHeight ?? 0

  const dragSplitter = (event: PointerEvent<HTMLDivElement>) => {
    const panel = panelNow(event.currentTarget)
    const startY = event.clientY
    const startHeight = panel
    const bar = event.currentTarget
    bar.setPointerCapture(event.pointerId)
    const move = (next: globalThis.PointerEvent) => setPanelHeight(clampPanelHeight(startHeight + startY - next.clientY, visibleHeight(), below))
    const stop = () => {
      bar.removeEventListener('pointermove', move)
      bar.removeEventListener('pointerup', stop)
      bar.removeEventListener('pointercancel', stop)
    }
    bar.addEventListener('pointermove', move)
    bar.addEventListener('pointerup', stop)
    bar.addEventListener('pointercancel', stop)
  }
  const nudgeSplitter = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowUp' ? 24 : event.key === 'ArrowDown' ? -24 : 0
    if (step === 0) return
    event.preventDefault()
    setPanelHeight(clampPanelHeight(panelNow(event.currentTarget) + step, visibleHeight(), below))
  }

  const showPanel = () => {
    const card = sectionRef.current?.getBoundingClientRect()
    const table = tableRef.current?.getBoundingClientRect()
    const toggleRow = toggleRowRef.current?.getBoundingClientRect()
    const under = card && toggleRow ? card.bottom - toggleRow.top : 0
    setBelow(under)
    setChrome(card && table ? card.height - table.height : 0)
    setPanelHeight((now) => now || defaultPanelHeight(visibleHeight(), under))
    setPortalShown(true)
  }

  const togglePortal = () => {
    if (portalShown) {
      setPortalClosing((now) => !now)
      return
    }
    // after a fallback the embedded view is tried again: the user may have closed the window, and the backend
    // may be able to embed now. If it can not, it focuses or recreates the window and the panel hides again.
    portalInWindow.current = false
    showPanel()
  }

  const pause = () => {
    pauseRequested.current = true
    void uploadApi.pause()
  }

  const markChosen = async () => {
    const names = chosen
    if (names.length === 0) return
    setRunning(true)
    try {
      const report = await uploadApi.markFilesSubmitted(names)
      setSelected(new Set())
      say(`Отмечено отправленными: ${report.count}`, report.count === 0)
    } catch (reason) {
      say(`ОШИБКА: ${reason}`, true)
    } finally {
      setRunning(false)
      window.dispatchEvent(new Event(DATA_CHANGED_EVENT))
    }
  }

  const markable = selectionState(chosen.length, markableNames.length)
  const toggleAll = () => setSelected(markable === 'all' ? new Set() : new Set(markableNames))

  const toggleChosen = (name: string, on: boolean) =>
    setSelected((now) => {
      const next = new Set(now)
      if (on) next.add(name)
      else next.delete(name)
      return next
    })

  const rows = useMemo(() => rowsFromQueue(files, running && !askingKey, current), [files, running, askingKey, current])
  const totals = totalsOf(rows)
  const ordered = useMemo(() => sortedRows(rows, sort.field, sort.descending), [rows, sort])
  const shownPage = Math.min(page, Math.max(0, Math.ceil(ordered.length / PAGE_SIZE) - 1))
  const visible = ordered.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE)
  const waiting = totals.done < totals.total
  const hint = uploadHint(totals)

  const sortBy = (field: UploadSort) => {
    setSort((now) => ({ field, descending: now.field === field && !now.descending }))
    setPage(0)
  }
  const failOpen = (reason: string) => say(reason, true)
  const open = (path: string) => openFile(path, failOpen)
  const fileMenu = useFileMenu(failOpen)

  return (
    <div ref={pageRef} className="flex h-full flex-col gap-4 overflow-y-auto p-6">
      <section ref={sectionRef} className="flex min-h-0 flex-1 flex-col gap-3 rounded-lg border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="shrink-0 whitespace-nowrap">
            <h2 className="text-base font-semibold">Очередь загрузки</h2>
            <p className="text-sm text-ink-muted">{ordered.length > 0 ? summaryText(totals) : 'В очереди пусто'}</p>
          </div>
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
            <button type="button" className={secondary} disabled={running || totals.failed === 0} onClick={() => void run()}>
              Повторить ошибки
            </button>
            <button type="button" className={secondary} disabled={!running || askingKey} onClick={pause}>
              Пауза
            </button>
            <button
              type="button"
              disabled={running || !waiting}
              title={hint}
              onClick={() => void run()}
              className="h-8 rounded-md bg-accent px-4 text-sm font-medium text-accent-ink outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:opacity-50"
            >
              Загрузить
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="font-medium">Портал</span>
            <label className="flex items-center gap-1" title="Отметить «Created using generative AI tools» у каждой группы">
              <input type="checkbox" checked={fill.generativeAi} onChange={(event) => setFill({ ...fill, generativeAi: event.target.checked })} />
              Generative AI
            </label>
            <label className="flex items-center gap-1" title="Отметить «People and Property are fictional»; нужен Generative AI">
              <input type="checkbox" disabled={!fill.generativeAi} checked={fill.generativeAi && fill.fictional} onChange={(event) => setFill({ ...fill, fictional: event.target.checked })} />
              Вымышленные люди и объекты
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <button type="button" data-testid="fill-portal" className={secondary} disabled={filling} title="Откроет панель портала на время заполнения и закроет её после; заполнит все загруженные файлы по категориям, без отправки на проверку" onClick={() => void fillPortal()}>
              {fillLabel}
            </button>
            {filling && (
              <button type="button" className={secondary} onClick={() => void uploadApi.cancelPortalFill()}>
                Отмена
              </button>
            )}
          </div>
        </div>
        {filling && waitStatus && (
          <p aria-live="polite" className="select-text break-words text-xs text-ink-muted">
            {waitStatus}
          </p>
        )}
        {!filling && fillEmpty && <p className="text-xs text-ink-muted">нет загруженных файлов</p>}
        {!filling && skippedNames.length > 0 && (
          <p aria-live="polite" className="select-text break-words text-xs text-ink-muted" title={`${SKIPPED_HINT}:\n${skippedNames.join('\n')}`}>
            {skippedText(skippedNames)}
          </p>
        )}
        {!filling && fillErrors.length > 0 && (
          <div aria-live="polite" className="flex flex-col gap-1 text-xs">
            <div className="flex items-center gap-2">
              <span className={hasRealErrors(fillErrors) ? 'text-danger' : 'text-ink-muted'}>{issuesSummary(fillErrors)}</span>
              <button
                type="button"
                aria-expanded={errorsOpen}
                onClick={() => setErrorsOpen((now) => !now)}
                className="text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
              >
                {errorsOpen ? 'Скрыть' : 'Показать'}
              </button>
            </div>
            {errorsOpen && (
              <ul className="max-h-32 select-text overflow-y-auto rounded-md bg-sunken px-3 py-2">
                {collapseIssues(fillErrors, PORTAL_WAIT_MINUTES).map((row) => (
                  <li key={`${row.reason.kind}|${row.reason.text}`} title={row.fulls.join('\n')} className="break-words">
                    <span className={row.reason.kind === 'error' ? 'text-danger' : 'text-ink-muted'}>
                      {row.reason.text}
                      {row.count > 1 ? ` ×${row.count}` : ''}
                    </span>
                    {row.groups.length > 0 && <span className="text-ink-muted">{`: ${row.groups.join(', ')}`}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="flex items-center gap-3">
          <div className="flex-1">
            <ProgressBar fraction={fractionOf(totals)} label="Общий прогресс" runKey={runId} />
          </div>
          <span className="text-sm text-ink-muted">{ordered.length > 0 ? progressText(totals) : ''}</span>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            className={secondary}
            disabled={running || filling || chosen.length === 0}
            title="Пометить отправленными только отмеченные файлы, например уже отправленные в портале вручную"
            onClick={() => void markChosen()}
          >
            Отметить выбранные отправленными ({chosen.length})
          </button>
        </div>

        <div ref={tableRef} className="flex-1 overflow-auto" style={{ minHeight: MIN_TABLE_HEIGHT }}>
          <table className="w-full table-fixed border-collapse text-sm">
            <colgroup>
              {COLUMNS.map(({ field, width }) => (
                <col key={field} style={width ? { width } : undefined} />
              ))}
              <col style={{ width: '140px' }} />
            </colgroup>
            <thead className="sticky top-0 z-10 bg-surface text-left text-xs text-ink-muted">
              <tr>
                {COLUMNS.map(({ field, title }) => (
                  <th
                    key={field}
                    className="border-b border-line px-2 py-2 font-medium"
                    aria-sort={sort.field === field ? (sort.descending ? 'descending' : 'ascending') : 'none'}
                  >
                    <div className="flex items-center gap-2">
                      {field === 'name' && (
                        <input
                          type="checkbox"
                          aria-label="Выбрать все файлы"
                          title="Отметить все файлы со статусом «На SFTP» или «Заполнен»"
                          checked={markable === 'all'}
                          ref={(box) => {
                            if (box) box.indeterminate = markable === 'some'
                          }}
                          disabled={running || filling || markableNames.length === 0}
                          onChange={toggleAll}
                          className="size-4 accent-accent"
                        />
                      )}
                      <button type="button" onClick={() => sortBy(field)} className="text-left outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
                        {title}
                        {sort.field === field ? (sort.descending ? ' ▼' : ' ▲') : ''}
                      </button>
                    </div>
                  </th>
                ))}
                <th className="border-b border-line px-2 py-2 font-medium">Портал</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => {
                const view = STATE_VIEWS[row.state]
                return (
                  <tr
                    key={row.filename}
                    className="select-none border-b border-line hover:bg-sunken"
                    style={{ height: THUMB_SIDE + ROW_PADDING }}
                    onDoubleClick={() => open(row.path)}
                    onContextMenu={fileMenu.open(row.path)}
                  >
                    <td className="px-2">
                      <div className="flex items-center gap-2">
                        {markableSet.has(row.filename) ? (
                          <input
                            type="checkbox"
                            aria-label={`Выбрать ${row.filename}`}
                            className="size-4 shrink-0 accent-accent"
                            checked={selected.has(row.filename)}
                            disabled={running || filling}
                            onChange={(event) => toggleChosen(row.filename, event.target.checked)}
                          />
                        ) : (
                          <span aria-hidden className="inline-block size-4 shrink-0" />
                        )}
                        <Thumb key={row.path} path={row.path} side={THUMB_SIDE} />
                        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={row.path}>
                          {row.filename}
                        </span>
                      </div>
                    </td>
                    <td className="px-2 text-ink-muted">{formatSize(row.size)}</td>
                    <td className="px-2 pr-4">
                      <ProgressBar fraction={row.progress} label={`Прогресс ${row.filename}`} runKey={runId} />
                    </td>
                    <td className="px-2">
                      <span className="inline-flex items-center gap-2">
                        <span aria-hidden className={`size-2.5 rounded-full ${view.dot}`} />
                        {view.label}
                      </span>
                    </td>
                    <td className="px-2">
                      <FillMark state={fileFill.get(row.filename)} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {fileMenu.menu}
        </div>

        <Pager total={ordered.length} pageSize={PAGE_SIZE} page={shownPage} onPage={setPage} />
        <div ref={toggleRowRef} className="flex items-center gap-3">
          <button type="button" className={secondary} onClick={togglePortal}>
            {portalShown && !portalClosing ? 'Закрыть портал' : 'Открыть портал'}
          </button>
        </div>
        {portalShown && (
          <>
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="Граница между таблицей и порталом"
              tabIndex={0}
              onPointerDown={dragSplitter}
              onKeyDown={nudgeSplitter}
              className="-my-1.5 h-1.5 shrink-0 cursor-row-resize touch-none rounded bg-line outline-none hover:bg-line-strong focus-visible:ring-2 focus-visible:ring-accent"
            />
            <PortalPanel
              height={panelHeight}
              hidden={(!active && !filling) || askingKey || fileMenu.menu !== null}
              watch={sectionRef}
              chrome={chrome}
              anchor={toggleRowRef}
              clip={pageRef}
              closing={portalClosing}
              onClose={() => setPortalClosing(true)}
              onClosed={() => {
                setPortalShown(false)
                setPortalClosing(false)
              }}
              onFallback={() => {
                portalInWindow.current = true
                setPortalShown(false)
                setPortalClosing(false)
              }}
              onFail={(reason) => {
                panelFailed.current = true
                setPortalShown(false)
                setPortalClosing(false)
                say(`Портал: ${reason}`, true)
              }}
            />
          </>
        )}
        <div className="flex items-center gap-3">
          <p
            aria-live="polite"
            className={`min-h-4 min-w-0 flex-1 text-xs ${notice?.error ? 'select-text break-words text-danger' : 'truncate text-ink-muted'}`}
          >
            {notice?.text}
          </p>
        </div>
      </section>
    </div>
  )
}
