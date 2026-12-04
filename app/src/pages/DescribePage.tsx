import { useEffect, useRef, type ReactNode } from 'react'
import { Pager } from '../components/Pager'
import { ProgressBar } from '../components/ProgressBar'
import { Segmented } from '../components/form'
import { ListIcon, TilesIcon } from '../components/icons'
import { openFile } from '../components/useFileMenu'
import { EDITABLE_STATUSES, FILTER_ALL, RECAPTIONABLE, modelTitle } from '../lib/describe'
import { viewOf } from '../lib/status'
import { BulkBar } from './describe/BulkBar'
import { FilesTable } from './describe/FilesTable'
import { MetaPanel } from './describe/MetaPanel'
import { TilesGrid } from './describe/TilesGrid'
import { useCaption } from './describe/useCaption'
import { THUMB_SIDES, useDescribe, type ThumbSize, type ViewMode } from './describe/useDescribe'
import type { PageProps } from './pages'

const PERCENT = 100

const VIEWS: ReadonlyArray<{ value: ViewMode; label: ReactNode; title: string }> = [
  { value: 'list', label: <ListIcon />, title: 'Список' },
  { value: 'tiles', label: <TilesIcon />, title: 'Плитки' },
]
const SIZES: ReadonlyArray<{ value: ThumbSize; label: string }> = [
  { value: 'S', label: 'S' },
  { value: 'M', label: 'M' },
  { value: 'L', label: 'L' },
]

export function DescribePage({ active }: PageProps) {
  const state = useDescribe(active)
  const caption = useCaption({ say: state.say })
  const { visible, pageRows, marked, markedCount, selected, selectedRow, actions } = state
  const [thumbRow, thumbTile] = THUMB_SIDES[state.thumbSize]
  const index = visible.findIndex((row) => row.filename === selected)
  const allState = markedCount === 0 ? 'none' : markedCount === visible.length ? 'all' : 'some'
  const runCaption = () => {
    // nothing marked: every new file; something marked: only the marked ones that may be captioned
    const targets =
      markedCount > 0
        ? state.rows.filter((row) => marked.has(row.filename) && RECAPTIONABLE.includes(row.status))
        : null
    const described = targets?.filter((row) => row.status !== 'needs_metadata').length ?? 0
    void caption.start(targets ? targets.map((row) => row.filename) : null, targets !== null, described)
  }
  const listRef = useRef<HTMLDivElement>(null)

  // Arrow keys move the open file: up/down in the table, all four in tiles (a row of tiles is one step up/down).
  const { step, selected: openName } = state
  const view = state.view
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing = target?.closest('input, select, textarea, [contenteditable="true"]')
      if (typing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      const tiles = view === 'tiles'
      const items = tiles ? [...(listRef.current?.querySelectorAll('li') ?? [])] : []
      const perRow = Math.max(1, items.filter((item) => item.offsetTop === items[0]?.offsetTop).length)
      const delta = { ArrowDown: tiles ? perRow : 1, ArrowUp: tiles ? -perRow : -1, ArrowRight: tiles ? 1 : 0, ArrowLeft: tiles ? -1 : 0 }[event.key]
      if (!delta) return
      event.preventDefault()
      step(delta)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, view, step])

  // The moved-to file stays in sight.
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"], [aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [openName, state.page, view])

  const fail = (reason: string) => state.say(reason, true)
  const open = (path: string) => openFile(path, fail)

  return (
    <div className="flex h-full gap-4 p-6">
      <section className="flex min-w-0 flex-1 flex-col gap-3 rounded-lg border border-line bg-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-1 text-base font-semibold">Файлы</h2>
          <select
            value={caption.model}
            aria-label="Модель Claude"
            disabled={caption.running}
            onChange={(event) => caption.setModel(event.target.value)}
            className="h-8 rounded-md border border-line-strong bg-surface px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
          >
            {caption.models.map(({ id, note }) => (
              <option key={id} value={id} title={`${id} — ${note}`}>
                {modelTitle(id)}
              </option>
            ))}
          </select>
          {caption.running ? (
            <button
              type="button"
              onClick={caption.cancel}
              className="h-8 rounded-md border border-line-strong bg-surface px-3 text-sm outline-none hover:bg-sunken focus-visible:ring-2 focus-visible:ring-accent"
            >
              Отмена
            </button>
          ) : (
            <button
              type="button"
              disabled={!caption.model}
              title={markedCount > 0 ? 'Подписать отмеченные файлы' : 'Подписать все новые файлы'}
              onClick={runCaption}
              className="h-8 rounded-md bg-accent px-3 text-sm font-medium text-white outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
            >
              ✦ Caption
            </button>
          )}
          {state.reviewCount > 0 && (
            <button
              type="button"
              title="Одобрить все файлы со статусом «Проверить»"
              onClick={() => void actions.approve(null)}
              className="h-8 rounded-md border border-line-strong bg-surface px-3 text-sm outline-none hover:bg-sunken focus-visible:ring-2 focus-visible:ring-accent"
            >
              Approve ({state.reviewCount})
            </button>
          )}
          <span className="flex-1" />
          <select
            value={state.filter}
            aria-label="Фильтр по статусу"
            onChange={(event) => state.changeFilter(event.target.value)}
            className="h-8 rounded-md border border-line-strong bg-surface px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <option value={FILTER_ALL}>Все статусы</option>
            {EDITABLE_STATUSES.map((key) => (
              <option key={key} value={key}>
                {viewOf(key).label}
              </option>
            ))}
          </select>
          <Segmented value={state.thumbSize} options={SIZES} onChange={state.setThumbSize} />
          <Segmented value={state.view} options={VIEWS} onChange={state.changeView} />
        </div>

        <BulkBar
          marked={markedCount}
          total={visible.length}
          showSelectAll={state.view === 'tiles'}
          onToggleAll={state.toggleAll}
          onApply={(tag, category, contentType, status, ticks) => void actions.bulk(tag, category, contentType, status, ticks)}
        />

        <div ref={listRef} className="min-h-0 flex-1 overflow-auto">
          {state.view === 'list' ? (
            <FilesTable
              rows={pageRows}
              selected={selected}
              marked={marked}
              allState={allState}
              dims={state.dims}
              thumbSide={thumbRow}
              sort={state.sort}
              onSort={state.sortBy}
              onSelect={state.select}
              onToggleMark={state.toggleMark}
              onToggleAll={state.toggleAll}
              onSave={(filename, edit) => void actions.save(filename, edit)}
              onStatus={(filename, status) => void actions.moveFiles([filename], status)}
              onOpen={open}
              onError={fail}
            />
          ) : (
            <TilesGrid
              rows={pageRows}
              selected={selected}
              marked={marked}
              tileSide={thumbTile}
              onSelect={state.select}
              onToggleMark={state.toggleMark}
              onOpen={open}
              onError={fail}
            />
          )}
          {visible.length === 0 && (
            <p className="p-8 text-center text-sm text-ink-muted">Нет файлов для описания: сначала сканирование</p>
          )}
        </div>

        {caption.running && (
          <div className="flex items-center gap-3">
            <ProgressBar className="flex-1" fraction={caption.percent === null ? null : caption.percent / PERCENT} label="Подпись через Claude" indeterminate />
            <span className="text-xs text-ink-muted">{caption.progress?.message ?? 'Подписываю…'}</span>
          </div>
        )}
        <Pager total={visible.length} pageSize={state.pageSize} page={state.page} onPage={state.setPage} />
        <p aria-live="polite" className={`h-4 truncate text-xs ${state.notice?.error ? 'text-danger' : 'text-ink-muted'}`}>
          {state.notice?.text}
        </p>
      </section>

      <MetaPanel
        key={selectedRow?.filename ?? ''}
        row={selectedRow}
        dims={state.dims}
        hasPrev={index > 0}
        hasNext={index >= 0 && index < visible.length - 1}
        onSave={(filename, edit) => void actions.save(filename, edit)}
        onStatus={(filename, status) => void actions.moveFiles([filename], status)}
        onApprove={(filename) => void actions.approve([filename])}
        onStep={state.step}
        caption={{
          models: caption.models,
          model: caption.model,
          running: caption.running,
          onModel: caption.setModel,
          // a file that already has text asks before it is replaced
          onRun: (row) => void caption.start([row.filename], true, row.status === 'needs_metadata' ? 0 : 1),
        }}
      />
    </div>
  )
}
