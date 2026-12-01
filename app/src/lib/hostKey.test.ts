import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { HostKeyPrompt, SftpCheck } from './api'
import { KEY_BUTTONS, checkSftpWithConsent, hostKeyDialog, withHostKeyConsent } from './hostKey'

// The Tauri boundary: `invoke` (commands) and the confirmation dialog.
const invoke = vi.hoisted(() => vi.fn())
const message = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ message }))

const changed: HostKeyPrompt = {
  host: 'sftp.example.com',
  port: 22,
  keyType: 'ssh-ed25519',
  fingerprint: 'SHA256:new',
  previousFingerprint: 'SHA256:old',
}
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
  test('warns strongly about an unexpected key and shows the server, key type and both fingerprints', () => {
    const { text, title, kind } = hostKeyDialog(changed)
    expect(kind).toBe('error')
    expect(title).toContain('ВНИМАНИЕ')
    // true for a built-in key too: nothing says this user has seen the expected one
    expect(text).not.toMatch(/Был:|Стал:|прежн/)
    for (const part of [
      'sftp.example.com:22',
      'ssh-ed25519',
      'запомненным раньше или встроенным в приложение',
      'Ожидался: SHA256:old',
      'Получен: SHA256:new',
      'выдаёт себя за него',
      'знаете, почему ключ сервера сменился, или подключаетесь из доверенной сети',
      'Пароль пока не отправлен',
    ]) {
      expect(text).toContain(part)
    }
  })
})

describe('check SFTP with consent', () => {
  test('does not ask about a key that has not changed', async () => {
    fakeBackend([loggedIn])
    await expect(checkSftpWithConsent()).resolves.toBe(loggedIn.message)
    expect(message).not.toHaveBeenCalled()
  })

  test('on a yes stores the key as shown and checks again', async () => {
    const calls = fakeBackend([asksFor(changed), loggedIn])
    message.mockResolvedValue('Принять ключ')

    await expect(checkSftpWithConsent()).resolves.toBe(loggedIn.message)

    expect(calls).toEqual(['check_sftp', 'trust_sftp_host_key', 'check_sftp'])
    expect(invoke).toHaveBeenCalledWith('trust_sftp_host_key', { host: 'sftp.example.com', port: 22, fingerprint: 'SHA256:new' })
  })

  test('offers the refusal first and accepting only as the middle button', async () => {
    fakeBackend([asksFor(changed)])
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

  test('keeps the expected key when the received one is declined', async () => {
    const calls = fakeBackend([asksFor(changed)])
    message.mockResolvedValue('Не принимать')

    await expect(checkSftpWithConsent()).rejects.toThrow('ожидаемый ключ не изменён')
    expect(calls).toEqual(['check_sftp'])
    expect(message).toHaveBeenCalledWith(expect.stringContaining('SHA256:old'), expect.objectContaining({ kind: 'error' }))
  })

  test('asks only once when the key differs again on the retry', async () => {
    const other = { ...changed, fingerprint: 'SHA256:third' }
    const calls = fakeBackend([asksFor(changed), asksFor(other)])
    message.mockResolvedValue('Принять ключ')

    await expect(checkSftpWithConsent()).rejects.toThrow(
      'Подтверждённый ключ SHA256:new сохранён, но сервер показал другой: SHA256:third. Ничего не отправлено.',
    )
    expect(message).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['check_sftp', 'trust_sftp_host_key', 'check_sftp'])
  })

  test('does not retry when the key could not be stored', async () => {
    const calls = fakeBackend([asksFor(changed)], 'Повреждён файл ключей')
    message.mockResolvedValue('Принять ключ')

    await expect(checkSftpWithConsent()).rejects.toThrow('ключ сервера не сохранён. Повреждён файл ключей')
    expect(calls).toEqual(['check_sftp', 'trust_sftp_host_key'])
  })
})

describe('asking state', () => {
  test('is on for the dialog and off before the retry', async () => {
    fakeBackend([])
    const seen: string[] = []
    const answers = [{ prompt: changed }, { value: 'done' }]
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
