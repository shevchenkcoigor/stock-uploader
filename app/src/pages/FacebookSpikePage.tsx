import { listen } from '@tauri-apps/api/event'
import { useEffect, useRef, useState } from 'react'
import { fbSpikeApi } from '../lib/api'
import { boundsOf, createBoundsSync } from '../lib/portalBounds'
import type { PageProps } from './pages'

const DEFAULT_TEXT = 'Test post: title + gallery (4 images + 1 video)\n\nDescription line for the automation spike.'

/** Debug-only spike: publishes a test post through a hidden Facebook view; the view can be shown for sign-in. */
export function FacebookSpikePage({ active }: PageProps) {
  const area = useRef<HTMLDivElement>(null)
  const [text, setText] = useState(DEFAULT_TEXT)
  const [publishing, setPublishing] = useState(false)
  const [steps, setSteps] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [shown, setShown] = useState(false)
  const [done, setDone] = useState(false)
  const [post, setPost] = useState<{ id: string | null; url: string | null } | null>(null)
  // one queue, so a hide never overtakes a pending open
  const queue = useRef<Promise<unknown>>(Promise.resolve())

  // the view is only embedded on request (sign-in, debugging); publishing works with it hidden
  useEffect(() => {
    if (!active || !shown) return
    const enqueue = (task: () => Promise<unknown>) => {
      queue.current = queue.current.then(task).catch((reason) => setError(String(reason)))
    }
    const measure = () => (area.current ? boundsOf(area.current.getBoundingClientRect()) : null)
    let opened = false
    const sync = createBoundsSync(measure, (next) => {
      enqueue(async () => {
        if (opened) await fbSpikeApi.setBounds(next)
      })
    })
    enqueue(async () => {
      const first = measure()
      if (!first) return
      await fbSpikeApi.open(first)
      opened = true
      sync.forget()
      sync.schedule()
    })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => sync.schedule())
    if (area.current) observer?.observe(area.current)
    const onResize = () => sync.schedule()
    window.addEventListener('resize', onResize)
    return () => {
      sync.cancel()
      observer?.disconnect()
      window.removeEventListener('resize', onResize)
      // toggled off, page left or unmounted: hide only, the view stays alive for publishing
      enqueue(() => fbSpikeApi.hide())
    }
  }, [active, shown])

  useEffect(() => {
    const unlisten = listen<string[]>('fb-spike-progress', (event) => setSteps(event.payload))
    return () => {
      void unlisten.then((off) => off())
    }
  }, [])

  const publish = async () => {
    setPublishing(true)
    setError(null)
    setDone(false)
    setPost(null)
    setSteps([])
    try {
      const result = await fbSpikeApi.publish(text)
      setSteps(result.steps)
      if (result.status === 'error') setError(result.error ?? 'Неизвестная ошибка')
      else {
        setDone(true)
        setPost({ id: result.postId, url: result.postUrl })
      }
    } catch (reason) {
      setError(String(reason))
    } finally {
      setPublishing(false)
    }
  }

  return (
    <div className="flex h-full flex-col gap-2 p-4">
      <div className="flex shrink-0 items-start gap-3">
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={3}
          aria-label="Текст поста"
          className="min-w-0 flex-1 rounded-md border border-line-strong bg-surface px-2 py-1 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent"
        />
        <button
          type="button"
          disabled={publishing}
          onClick={() => void publish()}
          className="h-8 rounded-md bg-accent px-4 text-sm font-medium text-accent-ink outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:opacity-50"
        >
          Опубликовать в тестовую группу
        </button>
        <button
          type="button"
          disabled={publishing}
          onClick={() => setShown((value) => !value)}
          className="h-8 rounded-md border border-line-strong bg-surface px-3 text-sm text-ink outline-none hover:bg-sunken focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
        >
          {shown ? 'Скрыть Facebook' : 'Показать Facebook'}
        </button>
      </div>
      <div className={`shrink-0 truncate text-sm ${error ? 'text-danger' : 'text-ink-muted'}`} title={steps.join('\n')}>
        {error
          ? `Ошибка: ${error}`
          : publishing
            ? `Публикация… ${steps.at(-1) ?? ''}`
            : done
              ? `Готово. ${steps.at(-1) ?? ''}`
              : 'Готово к публикации'}
      </div>
      {error?.includes('not logged in') && (
        <div className="shrink-0 text-sm text-ink-muted">
          Войдите в Facebook: включите «Показать Facebook», войдите, затем опубликуйте снова.
        </div>
      )}
      {done && post && (
        <div className="shrink-0 text-sm text-ink-muted">
          {post.id ? (
            <>
              Пост найден: id {post.id}
              {post.url && <span className="ml-2 select-text break-all text-ink">{post.url}</span>}
            </>
          ) : (
            'Пост опубликован, но id пока не найден'
          )}
        </div>
      )}
      {shown && <div ref={area} data-testid="fb-spike-area" className="min-h-0 flex-1 rounded-md border border-line" />}
    </div>
  )
}
