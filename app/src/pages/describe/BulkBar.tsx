import { useState } from 'react'
import type { AiTicks, ContentType } from '../../lib/api'
import { CATEGORY_OPTIONS } from '../../lib/categories'
import { CONTENT_TYPE_OPTIONS } from '../../lib/contentTypes'
import { PICKABLE_STATUSES } from '../../lib/describe'
import { viewOf } from '../../lib/status'

const MIN_BULK = 2 // below this a file is edited in the side panel instead

const selectClass =
  'h-8 max-w-full rounded-md border border-line-strong bg-surface px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50'

interface Props {
  marked: number
  total: number
  onToggleAll: () => void
  /** Keyword to add or '', category code, file type, status and the AI ticks, each null or missing to leave unchanged. */
  onApply: (tag: string, category: string | null, contentType: ContentType | null, status: string | null, ticks: AiTicks) => void
  /** Tiles have no header, so the select-all checkbox lives here. */
  showSelectAll: boolean
}

/** A keyword is added to every marked file; the category, the file type and the status replace theirs. Empty fields change nothing. */
export function BulkBar({ marked, total, onToggleAll, onApply, showSelectAll }: Props) {
  const [tag, setTag] = useState('')
  const [category, setCategory] = useState('')
  const [contentType, setContentType] = useState('')
  const [status, setStatus] = useState('')
  const [generativeAi, setGenerativeAi] = useState('')
  const [fictional, setFictional] = useState('')
  const enabled = marked >= MIN_BULK
  // The fictional tick means nothing without Generative AI: its select is hidden and its value is not sent.
  const showFictional = generativeAi !== 'off'

  const apply = () => {
    const word = tag.trim()
    if (!enabled || (!word && !category && !contentType && !status && !generativeAi && !fictional)) return
    const ticks: AiTicks = {}
    if (generativeAi) ticks.generativeAi = generativeAi === 'on'
    if (showFictional && fictional) ticks.fictional = fictional === 'on'
    onApply(word, category || null, (contentType || null) as ContentType | null, status || null, ticks)
    setTag('')
    setCategory('')
    setContentType('')
    setStatus('')
    setGenerativeAi('')
    setFictional('')
  }

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md bg-sunken px-3 py-2">
      {showSelectAll && (
        <input
          type="checkbox"
          aria-label="Отметить все"
          checked={total > 0 && marked === total}
          ref={(box) => {
            if (box) box.indeterminate = marked > 0 && marked < total
          }}
          onChange={onToggleAll}
          className="size-4 accent-accent"
        />
      )}
      <span className="whitespace-nowrap text-sm font-semibold">Выбрано {marked}</span>
      <input
        value={tag}
        disabled={!enabled}
        onChange={(event) => setTag(event.target.value)}
        onKeyDown={(event) => event.key === 'Enter' && apply()}
        placeholder="Тег для всех — Enter"
        className="h-8 min-w-48 flex-1 select-text rounded-md border border-line-strong bg-surface px-3 text-sm outline-none placeholder:text-ink-muted focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
      />
      <select value={category} disabled={!enabled} onChange={(event) => setCategory(event.target.value)} className={selectClass}>
        <option value="">Категория</option>
        {CATEGORY_OPTIONS.map(({ code, name }) => (
          <option key={code} value={code}>
            {name}
          </option>
        ))}
      </select>
      <select
        value={contentType}
        disabled={!enabled}
        aria-label="Тип файла"
        onChange={(event) => setContentType(event.target.value)}
        className={selectClass}
      >
        <option value="">Тип файла</option>
        {CONTENT_TYPE_OPTIONS.map(({ value, name }) => (
          <option key={value} value={value}>
            {name}
          </option>
        ))}
      </select>
      <select value={status} disabled={!enabled} onChange={(event) => setStatus(event.target.value)} className={selectClass}>
        <option value="">Статус</option>
        {PICKABLE_STATUSES.map((key) => (
          <option key={key} value={key}>
            {viewOf(key).label}
          </option>
        ))}
      </select>
      <select
        value={generativeAi}
        disabled={!enabled}
        aria-label="Generative AI"
        onChange={(event) => setGenerativeAi(event.target.value)}
        className={selectClass}
      >
        <option value="">Generative AI</option>
        <option value="on">Generative AI: вкл</option>
        <option value="off">Generative AI: выкл</option>
      </select>
      {showFictional && (
        <select
          value={fictional}
          disabled={!enabled}
          aria-label="Вымышленные люди и объекты"
          onChange={(event) => setFictional(event.target.value)}
          className={selectClass}
        >
          <option value="">Вымышленные</option>
          <option value="on">Вымышленные: вкл</option>
          <option value="off">Вымышленные: выкл</option>
        </select>
      )}
      <button
        type="button"
        disabled={!enabled}
        onClick={apply}
        className="h-8 rounded-md border border-line-strong bg-surface px-3 text-sm outline-none hover:bg-window focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
      >
        Пометить
      </button>
    </div>
  )
}
