import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { HostKeyPrompt, SftpCheck } from './api'
import { KEY_BUTTONS, checkSftpWithConsent, hostKeyDialog, withHostKeyConsent } from './hostKey'

// The Tauri boundary: `invoke` (commands) and the confirmation dialog.
const invoke = vi.hoisted(() => vi.fn())
const message = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ message }))

const unknown: HostKeyPrompt = {
  host: 'sftp.example.com',
  port: 22,
  keyType: 'ssh-ed25519',
  fingerprint: 'SHA256:new',
  previousFingerprint: null,
}
const changed: HostKeyPrompt = { ...unknown, previousFingerprint: 'SHA256:old' }
const loggedIn: SftpCheck = { kind: 'ok', message: 'Вход выполнен: u@sftp.example.com:22' }
const asksFor = (prompt: HostKeyPrompt): SftpCheck => ({ kind: 'hostKey', prompt })

/** `check_sftp` answers with `checks` in turn; `trust_sftp_host_key` fails with `trustError` when given. */
function fakeBackend(checks: SftpCheck[], trustError?: string) {
  const calls: string[] = []
  invoke.mockImplementation(async (command: string) => {
    calls.push(command)
    if (command === 'check_sftp') return checks.shift()
    if (trustError) throw trustError
    return undefined
  })
  return calls
}

beforeEach(() => {
  invoke.mockReset()
  message.mockReset()
})

describe('host key dialog', () => {
  test('shows the server, key type and fingerprint of a server never seen', () => {
    const { text, kind } = hostKeyDialog(unknown)
    expect(kind).toBe('warning')
    for (const part of ['sftp.example.com:22', 'ssh-ed25519', 'SHA256:new', 'независимым источником', 'Пароль пока не отправлен']) {
      expect(text).toContain(part)
    }
    expect(text).not.toContain('Был:')
  })

  test('warns strongly about a changed key and shows both fingerprints', () => {
    const { text, title, kind } = hostKeyDialog(changed)
    expect(kind).toBe('error')
    expect(title).toContain('ВНИМАНИЕ')
    for (const part of ['выдаёт себя за этот сервер', 'Был: SHA256:old', 'Стал: SHA256:new', 'Пароль пока не отправлен']) {
      expect(text).toContain(part)
    }
  })
})

describe('check SFTP with consent', () => {
  test('does not ask about an accepted key', async () => {
    fakeBackend([loggedIn])
    await expect(checkSftpWithConsent()).resolves.toBe(loggedIn.message)
    expect(message).not.toHaveBeenCalled()
  })

  test('on a yes stores the key as shown and checks again', async () => {
    const calls = fakeBackend([asksFor(unknown), loggedIn])
    message.mockResolvedValue('Принять ключ')

    await expect(checkSftpWithConsent()).resolves.toBe(loggedIn.message)

    expect(calls).toEqual(['check_sftp', 'trust_sftp_host_key', 'check_sftp'])
    expect(invoke).toHaveBeenCalledWith('trust_sftp_host_key', { host: 'sftp.example.com', port: 22, fingerprint: 'SHA256:new' })
  })

  test('on a no stores nothing and says nothing was sent', async () => {
    const calls = fakeBackend([asksFor(unknown)])
    message.mockResolvedValue('Не принимать')

    await expect(checkSftpWithConsent()).rejects.toThrow('Ничего не отправлено: ключ сервера не принят.')
    expect(calls).toEqual(['check_sftp'])
  })

  test.each([unknown, changed])('offers the refusal first and accepting only as the middle button', async (prompt) => {
    fakeBackend([asksFor(prompt)])
    message.mockResolvedValue('Не принимать')

    await expect(checkSftpWithConsent()).rejects.toThrow()

    expect(KEY_BUTTONS).toEqual({ yes: 'Не принимать', no: 'Принять ключ', cancel: 'Отмена' })
    expect(message).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ buttons: KEY_BUTTONS }))
  })

  test.each(['Отмена', 'Cancel', 'Yes', 'Ok', ''])('refuses on any other result: "%s"', async (pressed) => {
    const calls = fakeBackend([asksFor(changed)])
    message.mockResolvedValue(pressed)

    await expect(checkSftpWithConsent()).rejects.toThrow('Ничего не отправлено')
    expect(calls).toEqual(['check_sftp'])
  })

  test('keeps the old key when a changed one is declined', async () => {
    const calls = fakeBackend([asksFor(changed)])
    message.mockResolvedValue('Не принимать')

    await expect(checkSftpWithConsent()).rejects.toThrow('сохранён прежний')
    expect(calls).toEqual(['check_sftp'])
    expect(message).toHaveBeenCalledWith(expect.stringContaining('SHA256:old'), expect.objectContaining({ kind: 'error' }))
  })

  test('asks only once when the key differs again on the retry', async () => {
    const other = { ...changed, fingerprint: 'SHA256:third' }
    const calls = fakeBackend([asksFor(unknown), asksFor(other)])
    message.mockResolvedValue('Принять ключ')

    await expect(checkSftpWithConsent()).rejects.toThrow(
      'Подтверждённый ключ SHA256:new сохранён, но сервер показал другой: SHA256:third. Ничего не отправлено.',
    )
    expect(message).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['check_sftp', 'trust_sftp_host_key', 'check_sftp'])
  })

  test('does not retry when the key could not be stored', async () => {
    const calls = fakeBackend([asksFor(unknown)], 'Повреждён файл ключей')
    message.mockResolvedValue('Принять ключ')

    await expect(checkSftpWithConsent()).rejects.toThrow('ключ сервера не сохранён. Повреждён файл ключей')
    expect(calls).toEqual(['check_sftp', 'trust_sftp_host_key'])
  })
})

describe('asking state', () => {
  test('is on for the dialog and off before the retry', async () => {
    fakeBackend([])
    const seen: string[] = []
    const answers = [{ prompt: unknown }, { value: 'done' }]
    message.mockImplementation(async () => {
      seen.push('dialog')
      return 'Принять ключ'
    })

    const outcome = await withHostKeyConsent(
      async () => {
        seen.push('attempt')
        return answers.shift()!
      },
      { onAsking: (asking) => seen.push(`asking ${asking}`) },
    )

    expect(outcome).toEqual({ value: 'done' })
    expect(seen).toEqual(['attempt', 'asking true', 'dialog', 'asking false', 'attempt'])
  })
})
