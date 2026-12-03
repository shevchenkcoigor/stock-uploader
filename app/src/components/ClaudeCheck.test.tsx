// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeCheckResult } from '../lib/api'
import { ClaudeCheck } from './ClaudeCheck'

function setup(checks: Array<() => Promise<ClaudeCheckResult>>, options: { beforeRun?: boolean; install?: () => Promise<string> } = {}) {
  const check = vi.fn()
  for (const result of checks) check.mockImplementationOnce(result)
  const install = vi.fn(options.install ?? (() => Promise.resolve('Установлено')))
  render(
    <ClaudeCheck
      beforeRun={() => Promise.resolve(options.beforeRun ?? true)}
      check={check}
      install={install}
      installText="Скачать скрипт?"
    />,
  )
  return { check, install }
}

const missing = () => Promise.resolve<ClaudeCheckResult>({ kind: 'missing', message: 'Claude не найден' })
const found = () => Promise.resolve<ClaudeCheckResult>({ kind: 'found', message: 'Claude найден: /bin/claude' })
const broken = () => Promise.reject(new Error('Claude найден, но не запускается'))

const checkButton = () => screen.getByRole('button', { name: 'Проверить Claude' })
const installButton = () => screen.queryByRole('button', { name: 'Установить Claude' })

async function askAndConfirm() {
  await userEvent.click(await screen.findByRole('button', { name: 'Установить Claude' }))
  await userEvent.click(screen.getByRole('button', { name: 'Скачать и запустить' }))
}

describe('ClaudeCheck', () => {
  afterEach(cleanup)

  it('shows the found text and no install button when claude is present', async () => {
    const { install } = setup([found])
    await userEvent.click(checkButton())
    expect((await screen.findByRole('status')).textContent).toBe('Claude найден: /bin/claude')
    expect(installButton()).toBeNull()
    expect(install).not.toHaveBeenCalled()
  })

  it('offers the install for a missing claude; cancel runs nothing', async () => {
    const { install } = setup([missing])
    await userEvent.click(checkButton())
    expect((await screen.findByRole('status')).textContent).toBe('Claude не найден')
    await userEvent.click(installButton()!)
    expect(screen.getByText('Скачать скрипт?')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(screen.queryByRole('group')).toBeNull()
    expect(install).not.toHaveBeenCalled()
  })

  it('offers no install when the check rejects', async () => {
    const { install } = setup([broken])
    await userEvent.click(checkButton())
    expect((await screen.findByRole('status')).textContent).toBe('Claude найден, но не запускается')
    expect(installButton()).toBeNull()
    expect(install).not.toHaveBeenCalled()
  })

  it('installs after accepting, re-checks and drops the install button', async () => {
    const { check, install } = setup([missing, found])
    await userEvent.click(checkButton())
    await askAndConfirm()
    expect((await screen.findByText(/Установлено/)).textContent).toBe('Установлено\nClaude найден: /bin/claude')
    expect(install).toHaveBeenCalledOnce()
    expect(check).toHaveBeenCalledTimes(2)
    expect(installButton()).toBeNull()
  })

  it('shows the error and keeps the install button when the install rejects', async () => {
    const { check } = setup([missing], { install: () => Promise.reject(new Error('Не удалось скачать')) })
    await userEvent.click(checkButton())
    await askAndConfirm()
    expect((await screen.findByText('Не удалось скачать')).getAttribute('role')).toBe('status')
    expect(installButton()).not.toBeNull()
    expect(check).toHaveBeenCalledOnce()
  })

  it('keeps the install button when the re-check after installing is still missing', async () => {
    setup([missing, missing])
    await userEvent.click(checkButton())
    await askAndConfirm()
    expect((await screen.findByText(/Установлено/)).textContent).toBe('Установлено\nClaude не найден')
    expect(installButton()).not.toBeNull()
  })

  it('drops the install button when the re-check after installing rejects', async () => {
    setup([missing, broken])
    await userEvent.click(checkButton())
    await askAndConfirm()
    expect((await screen.findByText(/Установлено/)).textContent).toBe('Установлено\nClaude найден, но не запускается')
    expect(installButton()).toBeNull()
  })

  it('does nothing when beforeRun returns false', async () => {
    const { check, install } = setup([found], { beforeRun: false })
    await userEvent.click(checkButton())
    expect(check).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
    expect(installButton()).toBeNull()
  })
})
