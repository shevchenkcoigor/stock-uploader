// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { NotificationsSection } from './NotificationsSection'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

function backend() {
  invoke.mockImplementation(async (command: string) => {
    if (command === 'notification_test') return undefined
    throw new Error(`unexpected ${command}`)
  })
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement

beforeEach(() => {
  invoke.mockReset()
})
afterEach(cleanup)

describe('Notifications section', () => {
  test('says plainly that the permission status is not available and has no status or request controls', async () => {
    backend()
    render(<NotificationsSection />)
    expect(
      screen.getByText('Статус разрешения на macOS недоступен приложению: проверьте System Settings → Notifications → Stock Uploader.'),
    ).toBeTruthy()
    expect(screen.queryByText(/Запросить разрешение/)).toBeNull()
    expect(screen.queryByText(/Статус:/)).toBeNull()
    expect(invoke).not.toHaveBeenCalled()
  })

  test('shows when the immediate test was sent and what to check if there is no banner', async () => {
    backend()
    const user = userEvent.setup()
    render(<NotificationsSection />)
    await user.click(button('Показать тестовое уведомление'))
    expect(await screen.findByText(/Отправлено системе в \d{2}:\d{2}:\d{2}\. Если баннера нет, причина в macOS/)).toBeTruthy()
    expect(screen.getByText(/Фокус \/ «Не беспокоить».*«None» \(System Settings → Notifications\)/)).toBeTruthy()
    expect(invoke).toHaveBeenCalledWith('notification_test', { delaySecs: undefined })
  })

  test('the delayed test says it will come in 5 seconds, then shows the same hint', async () => {
    backend()
    let finish: () => void = () => undefined
    invoke.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)))
    const user = userEvent.setup()
    render(<NotificationsSection />)
    expect(screen.getByText(/macOS не показывает баннер, пока приложение на переднем плане: нажмите и переключитесь/)).toBeTruthy()
    await user.click(button('Показать через 5 секунд'))
    expect(await screen.findByText('Уведомление придёт через 5 секунд')).toBeTruthy()
    expect(invoke).toHaveBeenCalledWith('notification_test', { delaySecs: 5 })
    finish()
    expect(await screen.findByText(/Отправлено системе в/)).toBeTruthy()
    expect(screen.queryByText('Уведомление придёт через 5 секунд')).toBeNull()
  })

  test('shows the error of the test notification inline', async () => {
    backend()
    invoke.mockRejectedValue('Не удалось показать уведомление')
    const user = userEvent.setup()
    render(<NotificationsSection />)
    await user.click(button('Показать тестовое уведомление'))
    expect(await screen.findByText('Не удалось показать уведомление')).toBeTruthy()
    expect(screen.queryByText(/Отправлено системе/)).toBeNull()
    await waitFor(() => expect(button('Показать тестовое уведомление').disabled).toBe(false))
  })
})
