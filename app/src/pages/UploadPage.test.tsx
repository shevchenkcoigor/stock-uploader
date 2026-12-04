// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { HostKeyPrompt, PrepareReport, QueueFile, SubmittedReport, UploadReport } from '../lib/api'
import { UploadPage } from './UploadPage'

// The Tauri boundary: `invoke` (commands), `listen` (events) and the confirmation dialog.
const invoke = vi.hoisted(() => vi.fn())
const ask = vi.hoisted(() => vi.fn())
const message = vi.hoisted(() => vi.fn())
const listeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>())

vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask, message }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler)
    return Promise.resolve(() => listeners.delete(name))
  },
}))

const prepared: PrepareReport = { total: 2, prepared: 2, current: 0, problems: [], failed: [], stopped: false }
const sent: UploadReport = { total: 2, uploaded: 2, failed: [], error: null, blocked: null, hostKey: null, stopped: false, uploadedFiles: ['a.jpg', 'b.jpg'] }

const prompt: HostKeyPrompt = {
  host: 'sftp.example.com',
  port: 22,
  keyType: 'ssh-rsa',
  fingerprint: 'SHA256:new',
  previousFingerprint: 'SHA256:old',
}
const unsent: UploadReport = { ...sent, uploaded: 0, hostKey: prompt }

/** An in-memory stand-in for the Rust commands: a queue whose files turn `uploaded` when the files are sent. */
function fakeBackend(overrides: { prepare?: PrepareReport; start?: UploadReport; firstStart?: UploadReport } = {}) {
  let firstStart = overrides.firstStart
  let files: QueueFile[] = ['a.jpg', 'b.jpg'].map((name) => ({ path: `/r/${name}`, filename: name, status: 'pending', size: 2048, error: null }))
  const calls: string[] = []
  const submitted: SubmittedReport = { count: 2 }
  invoke.mockImplementation(async (command: string) => {
    calls.push(command)
    switch (command) {
      case 'upload_queue':
        return files
      case 'upload_prepare':
        return overrides.prepare ?? prepared
      case 'upload_start':
        if (firstStart) {
          const report = firstStart
          firstStart = undefined
          return report
        }
        if (!overrides.start || overrides.start.uploaded > 0) {
          files = files.map((file) => ({ ...file, status: 'uploaded' }))
          // like the Rust side: a progress event per finished file, which makes the page re-read the queue
          for (const [index, file] of files.entries()) {
            const message = `uploaded ${file.filename}`
            listeners.get('upload-progress')?.({ payload: { done: index + 1, total: files.length, message, file: file.filename, sent: file.size, size: file.size } })
          }
        }
        return overrides.start ?? sent
      case 'upload_mark_submitted':
        return submitted
      case 'portal_fill_uploaded':
        return []
      default:
        return null // thumbnails and anything else the page does not depend on
    }
  })
  return { calls: () => calls.filter((name) => name.startsWith('upload_') && name !== 'upload_queue') }
}

const renderPage = () => render(<UploadPage active navigate={() => undefined} />)
const button = (name: string) => screen.getByRole('button', { name })

beforeEach(() => {
  invoke.mockReset()
  ask.mockReset()
  message.mockReset()
  listeners.clear()
})
afterEach(cleanup)

describe('Upload page', () => {
  test('shows a spinner, then a tick or a cross with the error, per file; no step log', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    let finish: (value: unknown) => void = () => undefined
    invoke.mockImplementation((command: string, args?: unknown) =>
      command === 'portal_fill_uploaded' ? new Promise((resolve) => (finish = resolve)) : base?.(command, args),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    await waitFor(() => expect(listeners.has('portal-group')).toBe(true))
    act(() => listeners.get('portal-group')?.({ payload: { category: 'People', contentType: 'photo', files: ['a.jpg'], status: 'running' } }))
    expect(await screen.findAllByRole('status', { name: 'Заполняется в портале' })).toHaveLength(1)
    act(() => listeners.get('portal-group')?.({ payload: { category: 'People', contentType: 'photo', files: ['a.jpg'], status: 'done' } }))
    act(() => listeners.get('portal-group')?.({ payload: { category: 'Animals', contentType: 'photo', files: ['b.jpg'], status: 'error', error: 'нет файлов' } }))
    expect(screen.getByRole('img', { name: 'Заполнено в портале' })).toBeTruthy()
    // a short reason is visible, the full text is in the tooltip
    expect(screen.getByText('нет файлов').closest('[title]')?.getAttribute('title')).toBe('нет файлов')
    finish([
      { category: 'People', contentType: 'photo', files: ['a.jpg'], status: 'done', steps: ['категория: People'] },
      { category: 'Animals', contentType: 'photo', files: ['b.jpg'], status: 'error', steps: ['шаг'], error: 'нет файлов' },
    ])
    expect(await screen.findByText('Ошибок: 1 группа')).toBeTruthy()
    await userEvent.click(button('Показать'))
    expect(screen.getByText(': Animals (фото)')).toBeTruthy()
    // no step log on this page
    expect(screen.queryByText('Показать шаги')).toBeNull()
    expect(screen.queryByText('шаг')).toBeNull()
  })

  test('a waiting group shows «ждёт, нет в портале» in the Портал column, then the final state', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    let finish: (value: unknown) => void = () => undefined
    invoke.mockImplementation((command: string, args?: unknown) =>
      command === 'portal_fill_uploaded' ? new Promise((resolve) => (finish = resolve)) : base?.(command, args),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    await waitFor(() => expect(listeners.has('portal-group')).toBe(true))
    const send = (status: string) =>
      act(() => listeners.get('portal-group')?.({ payload: { category: 'People', files: ['a.jpg'], status, skipped: [] } }))
    send('waiting')
    expect(screen.getByText('ждёт, нет в портале')).toBeTruthy()
    expect(screen.queryByRole('status', { name: 'Заполняется в портале' })).toBeNull()
    expect(screen.queryByText('ошибка')).toBeNull()
    send('running')
    expect(screen.queryByText('ждёт, нет в портале')).toBeNull()
    expect(screen.getByText('заполняется…')).toBeTruthy()
    send('done')
    expect(screen.getByText('заполнен')).toBeTruthy()
    finish([{ category: 'People', files: ['a.jpg'], status: 'done', steps: [], skipped: [] }])
    await screen.findByText(/Заполнено 1 из/)
  })

  test('shows the wait status while filling and cancels through the command', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    let finish: (value: unknown) => void = () => undefined
    invoke.mockImplementation((command: string, args?: unknown) =>
      command === 'portal_fill_uploaded' ? new Promise((resolve) => (finish = resolve)) : base?.(command, args),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    expect(screen.queryByText('Отмена')).toBeNull()
    await user.click(button('Загрузить'))
    await waitFor(() => expect(listeners.has('portal-wait')).toBe(true))
    act(() => listeners.get('portal-wait')?.({ payload: 'ждём файлы в портале, попытка 3, осталось 25 мин' }))
    expect(await screen.findByText('ждём файлы в портале, попытка 3, осталось 25 мин')).toBeTruthy()
    await user.click(button('Отмена'))
    expect(invoke).toHaveBeenCalledWith('portal_fill_cancel')
    finish([])
    await screen.findByText('нет загруженных файлов')
    expect(screen.queryByText(/ждём файлы/)).toBeNull()
  })

  test('reloads the queue after a fill, so saved files show «Заполнен»', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    let filled = false
    let sentNow = false
    invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'upload_queue') {
        return [{ path: '/r/a.jpg', filename: 'a.jpg', status: filled ? 'filled' : sentNow ? 'uploaded' : 'pending', size: 2048, error: null }]
      }
      if (command === 'upload_start') sentNow = true
      if (command === 'portal_fill_uploaded') {
        filled = true
        return [{ category: 'People', contentType: 'photo', files: ['a.jpg'], status: 'done', steps: [], skipped: [] }]
      }
      return base?.(command, args)
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    expect(screen.queryByText('Заполнен')).toBeNull()
    await user.click(button('Загрузить'))
    expect(await screen.findByText('Заполнен')).toBeTruthy()
  })

  test('fills the portal right after the upload, for every uploaded file of the fresh queue', async () => {
    fakeBackend({ start: { ...sent, uploaded: 1, uploadedFiles: ['a.jpg'] } })
    const base = invoke.getMockImplementation()
    invoke.mockImplementation(async (command: string, args?: unknown) =>
      command === 'portal_fill_uploaded' ? [] : base?.(command, args),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    expect(screen.queryByText('Заполнить')).toBeNull()
    expect(screen.queryByLabelText('Generative AI')).toBeNull()
    await user.click(button('Загрузить'))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('portal_fill_uploaded', { files: ['a.jpg', 'b.jpg'], save: true, waitMinutes: 30 }))
    expect(await screen.findByText('нет загруженных файлов')).toBeTruthy()
  })

  test('does not touch the portal when nothing was uploaded', async () => {
    fakeBackend({ start: { ...sent, uploaded: 0, failed: ['a.jpg'], uploadedFiles: [] } })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    await screen.findByText(/Загружено: 0 из 2/)
    expect(invoke).not.toHaveBeenCalledWith('portal_fill_uploaded', expect.anything())
  })

  test('retries the fill for files already on SFTP when nothing new was uploaded', async () => {
    fakeBackend({ start: { ...sent, total: 0, uploaded: 0, uploadedFiles: [] } })
    const base = invoke.getMockImplementation()
    invoke.mockImplementation(async (command: string, args?: unknown) =>
      command === 'upload_queue'
        ? ['a.jpg', 'b.jpg'].map((name) => ({ path: `/r/${name}`, filename: name, status: 'uploaded', size: 2048, error: null }))
        : base?.(command, args),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('portal_fill_uploaded', { files: ['a.jpg', 'b.jpg'], save: true, waitMinutes: 30 }))
  })

  test('a portal that cannot be used shows the failure as a fill error', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'portal_fill_uploaded') throw new Error('портал не открыт')
      return base?.(command, args)
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    // a failure of the whole call has no group: one error, not «1 группа»
    expect(await screen.findByText('Ошибка')).toBeTruthy()
  })

  test('fills the uploaded files by their own categories and marks the files per group', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    invoke.mockImplementation(async (command: string, args?: unknown) =>
      command === 'portal_fill_uploaded'
        ? [
            { category: 'People', contentType: 'photo', files: ['a.jpg', 'b.jpg'], status: 'done', steps: ['категория: People'] },
            { category: 'Animals', contentType: 'photo', files: ['c.jpg'], status: 'error', steps: [], error: 'в портале нет файлов: c.jpg' },
          ]
        : base?.(command, args),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    expect(screen.queryByLabelText('Save work после группы')).toBeNull()
    await user.click(button('Загрузить'))

    expect(await screen.findByText('Ошибок: 1 группа')).toBeTruthy()
    await user.click(button('Показать'))
    expect(screen.getByText('не найден за 30 мин')).toBeTruthy()
    expect(screen.getAllByRole('img', { name: 'Заполнено в портале' })).toHaveLength(2)
    expect(invoke).toHaveBeenCalledWith('portal_fill_uploaded', { files: ['a.jpg', 'b.jpg'], save: true, waitMinutes: 30 })
  })

  test('counts the filled files: events raise it, an error group does not count, the final value stays', async () => {
    const names = ['a.jpg', 'b.jpg', 'c.jpg']
    fakeBackend({ start: { ...sent, total: 3, uploaded: 3, uploadedFiles: names } })
    const base = invoke.getMockImplementation()
    let finish: (value: unknown) => void = () => undefined
    let sentAll = false
    invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === 'upload_queue') {
        return Promise.resolve(names.map((name) => ({ path: `/r/${name}`, filename: name, status: sentAll ? 'uploaded' : 'pending', size: 2048, error: null })))
      }
      if (command === 'upload_start') sentAll = true
      if (command === 'portal_fill_uploaded') return new Promise((resolve) => (finish = resolve))
      return base?.(command, args)
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    expect(await screen.findByText('Заполнено 0 из 3')).toBeTruthy()
    await waitFor(() => expect(listeners.has('portal-group')).toBe(true))
    act(() => listeners.get('portal-group')?.({ payload: { category: 'People', contentType: 'photo', files: ['a.jpg', 'b.jpg'], status: 'running' } }))
    expect(screen.getByText('Заполнено 0 из 3')).toBeTruthy()
    act(() => listeners.get('portal-group')?.({ payload: { category: 'People', contentType: 'photo', files: ['a.jpg', 'b.jpg'], status: 'done' } }))
    expect(screen.getByText('Заполнено 2 из 3')).toBeTruthy()
    act(() => listeners.get('portal-group')?.({ payload: { category: 'Animals', contentType: 'photo', files: ['c.jpg'], status: 'error', error: 'нет' } }))
    expect(screen.getByText('Заполнено 2 из 3')).toBeTruthy()
    finish([
      { category: 'People', contentType: 'photo', files: ['a.jpg', 'b.jpg'], status: 'done', steps: [] },
      { category: 'Animals', contentType: 'photo', files: ['c.jpg'], status: 'error', steps: [], error: 'нет' },
    ])
    // the final value stays after the fill, and the Отмена button is gone
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Отмена' })).toBeNull())
    expect(screen.getByText('Заполнено 2 из 3')).toBeTruthy()
  })

  test('the counter goes away when no uploaded files are left in the list', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    let names = ['a.jpg']
    let sentNow = false
    invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === 'upload_queue') {
        return Promise.resolve(names.map((name) => ({ path: `/r/${name}`, filename: name, status: sentNow ? 'uploaded' : 'pending', size: 2048, error: null })))
      }
      if (command === 'upload_start') sentNow = true
      if (command === 'portal_fill_uploaded') return Promise.resolve([{ category: 'People', contentType: 'photo', files: ['a.jpg'], status: 'done', steps: [] }])
      return base?.(command, args)
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    expect(await screen.findByText('Заполнено 1 из 1')).toBeTruthy()
    names = []
    act(() => window.dispatchEvent(new Event('data-changed')))
    await waitFor(() => expect(screen.queryByText(/Заполнено \d+ из/)).toBeNull())
  })

  test('shows the skipped files after a fill with the names in a tooltip and a dash on the file', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    invoke.mockImplementation(async (command: string, args?: unknown) =>
      command === 'portal_fill_uploaded'
        ? [{ category: 'People', files: ['a.jpg', 'b.jpg'], status: 'done', steps: [], skipped: ['b.jpg'] }]
        : base?.(command, args),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    const line = await screen.findByText('Пропущено в портале: 1')
    expect(line.getAttribute('title')).toBe('Нет в портале (отправлены на проверку или ещё не появились):\nb.jpg')
    expect(screen.getAllByRole('img', { name: 'Заполнено в портале' })).toHaveLength(1)
    expect(screen.getAllByRole('img', { name: 'Нет в портале, пропущен' })).toHaveLength(1)
  })

  test('marks only the ticked uploaded files as submitted, without asking', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    const uploaded = [
      { path: '/r/a.jpg', filename: 'a.jpg', status: 'uploaded', size: 2048, error: null },
      { path: '/r/b.jpg', filename: 'b.jpg', status: 'uploaded', size: 2048, error: null },
      { path: '/r/c.jpg', filename: 'c.jpg', status: 'pending', size: 2048, error: null },
      { path: '/r/d.jpg', filename: 'd.jpg', status: 'submitted', size: 2048, error: null },
    ]
    invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'upload_queue') return uploaded
      if (command === 'upload_mark_files_submitted') return { count: 1 }
      return base?.(command, args)
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    // only uploaded files have a checkbox
    expect(screen.getAllByRole('checkbox', { name: /^Выбрать (?!все файлы)/ })).toHaveLength(2)
    expect((button('Отметить выбранные отправленными (0)') as HTMLButtonElement).disabled).toBe(true)
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать b.jpg' }))
    await user.click(button('Отметить выбранные отправленными (1)'))
    expect(await screen.findByText('Отмечено отправленными: 1')).toBeTruthy()
    expect(invoke).toHaveBeenCalledWith('upload_mark_files_submitted', { filenames: ['b.jpg'] })
    expect(ask).not.toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: 'Отметить выбранные отправленными (0)' })).toBeTruthy()
  })

  test('filled files show their status and can be marked submitted with the uploaded ones', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    const queue = [
      { path: '/r/a.jpg', filename: 'a.jpg', status: 'uploaded', size: 2048, error: null },
      { path: '/r/b.jpg', filename: 'b.jpg', status: 'filled', size: 2048, error: null },
    ]
    invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'upload_queue') return queue
      if (command === 'upload_mark_files_submitted') return { count: 2 }
      return base?.(command, args)
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    expect(screen.getByText('Заполнен')).toBeTruthy()
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать все файлы' }))
    await user.click(button('Отметить выбранные отправленными (2)'))
    expect(invoke).toHaveBeenCalledWith('upload_mark_files_submitted', { filenames: ['a.jpg', 'b.jpg'] })
  })

  test('shows every file and offers only the upload', async () => {
    fakeBackend()
    renderPage()

    expect(await screen.findByText('a.jpg')).toBeTruthy()
    expect(screen.getByText('b.jpg')).toBeTruthy()
    // there is no batch select
    expect(screen.queryAllByRole('combobox')).toEqual([])
    expect(button('Загрузить').getAttribute('title')).toBe('Будет загружено: 2. Уже на SFTP, не загружаются повторно: 0')
    expect((button('Загрузить') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('checkbox', { name: 'Выбрать все файлы' }) as HTMLInputElement).disabled).toBe(true)
  })

  test('the row menu opens the file, and a failed open is shown', async () => {
    fakeBackend()
    renderPage()
    fireEvent.contextMenu(await screen.findByText('a.jpg'))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Открыть', 'Показать в папке', 'Скопировать путь'])
    const base = invoke.getMockImplementation()
    invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === 'open_path') throw new Error('Файл не найден')
      return base?.(command, args)
    })
    await userEvent.click(screen.getByRole('menuitem', { name: 'Открыть' }))
    expect(await screen.findByText(/Файл не найден/)).toBeTruthy()
    expect(invoke).toHaveBeenCalledWith('open_path', { path: '/r/a.jpg' })
  })

  test('double click on a row opens the file', async () => {
    fakeBackend()
    renderPage()
    await userEvent.dblClick(await screen.findByText('a.jpg'))
    expect(invoke).toHaveBeenCalledWith('open_path', { path: '/r/a.jpg' })
  })

  test('upload prepares the copies first, then sends them, then allows marking as submitted', async () => {
    const backend = fakeBackend()
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')

    await user.click(button('Загрузить'))

    expect(await screen.findByText('Загружено: 2 из 2, ошибок: 0')).toBeTruthy()
    expect(backend.calls()).toEqual(['upload_prepare', 'upload_start'])
    expect(invoke).toHaveBeenCalledWith('upload_prepare')
    expect(invoke).toHaveBeenCalledWith('upload_start')
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Выбрать все файлы' }) as HTMLInputElement).disabled).toBe(false))
    // the files are on SFTP but the fill saved none: «Загрузить» stays on to retry the fill
    expect((button('Загрузить') as HTMLButtonElement).disabled).toBe(false)
  })

  test('metadata Adobe would reject stops the run before anything is sent', async () => {
    const backend = fakeBackend({ prepare: { ...prepared, prepared: 0, problems: ['a.jpg: empty title'] } })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')

    await user.click(button('Загрузить'))

    expect(await screen.findByText(/Не подготовлено, исправьте на странице «Описание»: a\.jpg: empty title/)).toBeTruthy()
    expect(backend.calls()).toEqual(['upload_prepare'])
  })

  test('a dropped connection is reported and the files stay in the queue', async () => {
    fakeBackend({ start: { ...sent, uploaded: 0, error: 'cannot upload: нет соединения' } })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')

    await user.click(button('Загрузить'))

    expect(await screen.findByText(/Не удалось загрузить: cannot upload: нет соединения/)).toBeTruthy()
    expect((button('Загрузить') as HTMLButtonElement).disabled).toBe(false)
  })

  test('progress events from the backend update the status line', async () => {
    fakeBackend()
    renderPage()
    await screen.findByText('a.jpg')

    await waitFor(() => expect(listeners.has('upload-progress')).toBe(true))
    listeners.get('upload-progress')?.({ payload: { done: 1, total: 2, message: 'FAILED b.jpg: Permission denied', file: 'b.jpg', sent: 0, size: 2048 } })

    expect(await screen.findByText('FAILED b.jpg: Permission denied')).toBeTruthy()
  })

  test('the header checkbox ticks every uploaded file, with the indeterminate state, and the button marks them', async () => {
    fakeBackend()
    const base = invoke.getMockImplementation()
    const files = ['a.jpg', 'b.jpg'].map((name) => ({ path: `/r/${name}`, filename: name, status: 'uploaded', size: 2048, error: null }))
    files.push({ path: '/r/c.jpg', filename: 'c.jpg', status: 'pending', size: 2048, error: null })
    invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'upload_queue') return files
      if (command === 'upload_mark_files_submitted') return { count: 2 }
      return base?.(command, args)
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    expect(screen.queryByRole('button', { name: 'Отметить отправленным' })).toBeNull()
    const all = screen.getByRole('checkbox', { name: 'Выбрать все файлы' }) as HTMLInputElement
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать a.jpg' }))
    expect(all.indeterminate).toBe(true)
    await user.click(all)
    expect(all.checked).toBe(true)
    expect(all.indeterminate).toBe(false)
    await user.click(button('Отметить выбранные отправленными (2)'))
    expect(invoke).toHaveBeenCalledWith('upload_mark_files_submitted', { filenames: ['a.jpg', 'b.jpg'] })
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('Upload page and the server key', () => {
  const startUpload = async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
  }
  const disabled = (name: string) => (button(name) as HTMLButtonElement).disabled

  test('waits for the answer with pause off, then stores the key and uploads', async () => {
    const backend = fakeBackend({ firstStart: unsent })
    let answer: (pressed: string) => void = () => undefined
    message.mockReturnValue(new Promise<string>((resolve) => (answer = resolve)))
    await startUpload()

    await waitFor(() => expect(message).toHaveBeenCalledTimes(1))
    expect(message.mock.calls[0][0]).toContain('SHA256:new')
    await waitFor(() => expect(disabled('Пауза')).toBe(true))
    expect(disabled('Загрузить')).toBe(true)
    expect(screen.queryByText('Загружается')).toBeNull()
    expect(invoke).not.toHaveBeenCalledWith('trust_sftp_host_key', expect.anything())

    answer('Принять ключ')

    expect(await screen.findByText('Загружено: 2 из 2, ошибок: 0')).toBeTruthy()
    expect(invoke).toHaveBeenCalledWith('trust_sftp_host_key', { host: 'sftp.example.com', port: 22, fingerprint: 'SHA256:new' })
    expect(backend.calls()).toEqual(['upload_prepare', 'upload_start', 'upload_start'])
  })

  test('a pause pressed while connecting still asks about the key but does not upload', async () => {
    const backend = fakeBackend()
    const answerCommands = invoke.getMockImplementation()!
    let connected: (report: UploadReport) => void = () => undefined
    let starts = 0
    invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command !== 'upload_start' || (starts += 1) > 1) return answerCommands(command, args)
      return new Promise<UploadReport>((resolve) => (connected = resolve))
    })
    message.mockResolvedValue('Принять ключ')
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('a.jpg')
    await user.click(button('Загрузить'))
    await waitFor(() => expect(starts).toBe(1))

    await user.click(button('Пауза'))
    connected(unsent)

    expect(await screen.findByText('Загрузка приостановлена')).toBeTruthy()
    expect(invoke).toHaveBeenCalledWith('trust_sftp_host_key', expect.anything())
    expect(starts).toBe(1)
    expect(disabled('Загрузить')).toBe(false)

    // the pause belongs to that run only
    await user.click(button('Загрузить'))
    expect(await screen.findByText('Загружено: 2 из 2, ошибок: 0')).toBeTruthy()
    expect(backend.calls()).toContain('upload_start')
  })

  test('a declined key stores nothing, says nothing was sent and leaves the files queued', async () => {
    const backend = fakeBackend({ firstStart: unsent })
    message.mockResolvedValue('Не принимать')
    await startUpload()

    expect(await screen.findByText('Ничего не отправлено: полученный ключ сервера не принят, ожидаемый ключ не изменён.')).toBeTruthy()
    expect(backend.calls()).toEqual(['upload_prepare', 'upload_start'])
    expect(invoke).not.toHaveBeenCalledWith('trust_sftp_host_key', expect.anything())
    expect(disabled('Загрузить')).toBe(false)
    expect(disabled('Пауза')).toBe(true)
  })

  test('a changed key is shown with both fingerprints', async () => {
    fakeBackend({ firstStart: unsent })
    message.mockResolvedValue('Не принимать')
    await startUpload()

    expect(await screen.findByText(/полученный ключ сервера не принят/)).toBeTruthy()
    expect(message).toHaveBeenCalledWith(expect.stringMatching(/Ожидался: SHA256:old\nПолучен: SHA256:new/), expect.objectContaining({ kind: 'error' }))
  })
})

describe('Upload page with files already on SFTP', () => {
  test('lists them as done, skips them on upload and explains it on the button', async () => {
    invoke.mockImplementation(async (command: string) =>
      command === 'upload_queue'
        ? [
            { path: '/r/a.jpg', filename: 'a.jpg', status: 'uploaded', size: 2048, error: null },
            { path: '/r/b.jpg', filename: 'b.jpg', status: 'submitted', size: 2048, error: null },
            { path: '/r/c.jpg', filename: 'c.jpg', status: 'pending', size: 2048, error: null },
          ]
        : null,
    )
    renderPage()

    expect(await screen.findByText('c.jpg')).toBeTruthy()
    expect(screen.getByText('Отправлен')).toBeTruthy()
    expect(button('Загрузить').getAttribute('title')).toBe('Будет загружено: 1. Уже на SFTP, не загружаются повторно: 2')
  })

  describe('the portal panel', () => {
    const embedCalls = () => invoke.mock.calls.map(([command]) => command).filter((command: string) => command.startsWith('portal_embed') && command !== 'portal_embed_set_bounds')

    // jsdom lays nothing out: give the placeholder an area so there is something to send
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 200, 800, 300))
    })
    afterEach(() => vi.restoreAllMocks())

    function embedBackend(mode: 'embedded' | 'window') {
      fakeBackend()
      const base = invoke.getMockImplementation()
      invoke.mockImplementation(async (command: string, args?: unknown) =>
        command === 'portal_embed_open' ? mode : base?.(command, args),
      )
    }

    test('opens under the table and closes on the cross', async () => {
      embedBackend('embedded')
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Открыть портал'))
      expect(await screen.findByText('Contributor Portal')).toBeTruthy()
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('portal_embed_open', { bounds: { x: 10, y: 200, width: 800, height: 300 } }))
      await user.click(button('Закрыть портал'))
      expect(screen.queryByText('Contributor Portal')).toBeNull()
      expect(embedCalls().at(-1)).toBe('portal_embed_close')
    })

    test('closes with the cross in the panel header too, and the button offers to open again', async () => {
      embedBackend('embedded')
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Открыть портал'))
      await screen.findByText('Contributor Portal')
      await user.click(button('Закрыть панель'))
      expect(screen.queryByText('Contributor Portal')).toBeNull()
      expect(button('Открыть портал')).toBeTruthy()
    })

    test('after a fallback the next click tries to embed again, and never closes the window', async () => {
      embedBackend('window')
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Открыть портал'))
      await waitFor(() => expect(screen.queryByText('Contributor Portal')).toBeNull())
      await user.click(button('Открыть портал'))
      await waitFor(() => expect(embedCalls().filter((name) => name === 'portal_embed_open')).toHaveLength(2))
      await waitFor(() => expect(screen.queryByText('Contributor Portal')).toBeNull())
      expect(embedCalls()).not.toContain('portal_embed_close')
    })

    test('the panel is shown when the second try embeds', async () => {
      embedBackend('window')
      const base = invoke.getMockImplementation()
      let opens = 0
      invoke.mockImplementation(async (command: string, args?: unknown) =>
        command === 'portal_embed_open' ? (++opens === 1 ? 'window' : 'embedded') : base?.(command, args),
      )
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Открыть портал'))
      await waitFor(() => expect(screen.queryByText('Contributor Portal')).toBeNull())
      await user.click(button('Открыть портал'))
      expect(await screen.findByText('Contributor Portal')).toBeTruthy()
      await waitFor(() => expect(opens).toBe(2))
      expect(screen.getByRole('button', { name: 'Закрыть портал' })).toBeTruthy()
    })

    test('hides the portal when the page is left and shows it again on return', async () => {
      embedBackend('embedded')
      const user = userEvent.setup()
      const { rerender } = renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Открыть портал'))
      await screen.findByText('Contributor Portal')
      await waitFor(() => expect(embedCalls()).toEqual(['portal_embed_open']))
      rerender(<UploadPage active={false} navigate={() => undefined} />)
      await waitFor(() => expect(embedCalls().at(-1)).toBe('portal_embed_hide'))
      rerender(<UploadPage active navigate={() => undefined} />)
      await waitFor(() => expect(embedCalls().at(-1)).toBe('portal_embed_open'))
      expect(embedCalls()).not.toContain('portal_embed_close')
    })

    test('keeps the portal shown when the page is left during a portal fill', async () => {
      embedBackend('embedded')
      const base = invoke.getMockImplementation()
      invoke.mockImplementation((command: string, args?: unknown) =>
        command === 'portal_fill_uploaded' ? new Promise(() => undefined) : base?.(command, args),
      )
      const user = userEvent.setup()
      const { rerender } = renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Открыть портал'))
      await waitFor(() => expect(embedCalls()).toEqual(['portal_embed_open']))
      await user.click(button('Загрузить'))
      await screen.findByRole('button', { name: 'Отмена' })
      rerender(<UploadPage active={false} navigate={() => undefined} />)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(embedCalls()).toEqual(['portal_embed_open'])
    })

    test('a fill with the panel closed opens it and closes it after the fill', async () => {
      embedBackend('embedded')
      const base = invoke.getMockImplementation()
      invoke.mockImplementation((command: string, args?: unknown) =>
        // a real fill takes seconds: the panel is shown before it ends
        command === 'portal_fill_uploaded' ? new Promise((resolve) => setTimeout(() => resolve([]), 50)) : base?.(command, args),
      )
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Загрузить'))
      await waitFor(() => expect(embedCalls()).toContain('portal_embed_open'))
      await waitFor(() => expect(embedCalls().at(-1)).toBe('portal_embed_close'))
    })

    test('a fill that ends with the portal window on another site leaves the panel open', async () => {
      embedBackend('embedded')
      const base = invoke.getMockImplementation()
      const error = 'окно портала на auth.adobe.com, войдите в аккаунт Adobe и откройте страницу Uploads'
      invoke.mockImplementation((command: string, args?: unknown) =>
        command === 'portal_fill_uploaded'
          ? Promise.resolve([
              { category: 'People', contentType: 'photo', files: ['a.jpg'], status: 'error', error },
              { category: 'Animals', contentType: 'photo', files: ['b.jpg'], status: 'error', error },
            ])
          : base?.(command, args),
      )
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Загрузить'))
      // one error for the whole run, not one per group
      expect(await screen.findByText('Ошибка')).toBeTruthy()
      expect(screen.queryByText(/Ошибок:/)).toBeNull()
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(embedCalls()).not.toContain('portal_embed_close')
      expect(screen.getByText('Contributor Portal')).toBeTruthy()
    })

    test('hides the portal while the file menu is open', async () => {
      embedBackend('embedded')
      const user = userEvent.setup()
      renderPage()
      await user.click(button('Открыть портал'))
      await waitFor(() => expect(embedCalls()).toEqual(['portal_embed_open']))
      fireEvent.contextMenu(await screen.findByText('a.jpg'))
      await waitFor(() => expect(embedCalls().at(-1)).toBe('portal_embed_hide'))
      await user.keyboard('{Escape}')
      await waitFor(() => expect(embedCalls().at(-1)).toBe('portal_embed_open'))
    })

    test('hides the portal while the host key question is shown', async () => {
      embedBackend('embedded')
      const base = invoke.getMockImplementation()
      let finish: (report: UploadReport) => void = () => undefined
      invoke.mockImplementation((command: string, args?: unknown) =>
        command === 'upload_start' ? new Promise((resolve) => (finish = resolve)) : base?.(command, args),
      )
      message.mockImplementation(() => new Promise(() => undefined))
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('a.jpg')
      await user.click(button('Открыть портал'))
      await waitFor(() => expect(embedCalls()).toEqual(['portal_embed_open']))
      await user.click(button('Загрузить'))
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('upload_start'))
      finish({ ...sent, uploaded: 0, hostKey: prompt })
      await waitFor(() => expect(embedCalls().at(-1)).toBe('portal_embed_hide'))
    })
  })
})
