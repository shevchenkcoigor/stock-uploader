// The user's consent to an SFTP server key: what the dialog says and the single retry after a "yes".
import { message } from '@tauri-apps/plugin-dialog'
import { settingsApi, type HostKeyPrompt } from './api'

/** One try at an SFTP action: its value, or the server key that has to be accepted first. */
export type Attempt<T> = { prompt: HostKeyPrompt } | { value: T }

/** The value of the action, or what to say when it did not run; `error` is false when the user paused it. */
export type Consented<T> = { value: T } | { refused: string; error: boolean }

const ACCEPT = 'Принять ключ'

/**
 * The dialog's buttons, safe by position (tauri-plugin-dialog 2.8.4 over rfd 0.17): the first one is the
 * default on macOS and Windows, and on Windows and GTK closing the dialog or Esc is reported as the third.
 * So accepting sits in the middle, and only its exact label counts as consent.
 */
export const KEY_BUTTONS = { yes: 'Не принимать', no: ACCEPT, cancel: 'Отмена' }

export function hostKeyDialog(prompt: HostKeyPrompt): { text: string; title: string; kind: 'warning' | 'error' } {
  const server = `${prompt.host}:${prompt.port}`
  if (prompt.previousFingerprint === null) {
    return {
      title: 'Новый ключ SFTP-сервера',
      kind: 'warning',
      text: [
        `Ключ сервера ${server} ещё не подтверждён.`,
        '',
        `Тип ключа: ${prompt.keyType}`,
        `Отпечаток: ${prompt.fingerprint}`,
        '',
        'Прежде чем принять, сверьте отпечаток с независимым источником, например спросите поддержку Adobe.',
        '',
        'Пароль пока не отправлен. Принять этот ключ и продолжить?',
      ].join('\n'),
    }
  }
  return {
    title: 'ВНИМАНИЕ: ключ SFTP-сервера изменился',
    kind: 'error',
    text: [
      `Ключ сервера ${server} НЕ СОВПАДАЕТ с принятым раньше. Возможно, кто-то выдаёт себя за этот сервер, чтобы получить ваш пароль.`,
      '',
      `Тип ключа: ${prompt.keyType}`,
      `Был: ${prompt.previousFingerprint}`,
      `Стал: ${prompt.fingerprint}`,
      '',
      'Принимайте, только если сверили новый отпечаток с независимым источником и уверены, что сервер действительно сменил ключ.',
      '',
      'Пароль пока не отправлен. Принять новый ключ и продолжить?',
    ].join('\n'),
  }
}

const declinedText = (prompt: HostKeyPrompt) =>
  prompt.previousFingerprint === null
    ? 'Ничего не отправлено: ключ сервера не принят.'
    : 'Ничего не отправлено: новый ключ сервера не принят, сохранён прежний.'

interface ConsentOptions {
  /** True while nothing runs because the dialog is open or the key is being stored. */
  onAsking?: (asking: boolean) => void
  /** True when the user has paused the run: the key is still asked about, but the action is not retried. */
  isPaused?: () => boolean
}

/**
 * Runs an SFTP action. When the server's key has to be accepted, asks the user, stores the key and runs the
 * action once more. A second request on that retry is refused without a dialog, so there is no prompt loop.
 */
export async function withHostKeyConsent<T>(
  attempt: () => Promise<Attempt<T>>,
  { onAsking = () => undefined, isPaused = () => false }: ConsentOptions = {},
): Promise<Consented<T>> {
  const first = await attempt()
  if ('value' in first) return first
  const { prompt } = first
  onAsking(true)
  try {
    const { text, title, kind } = hostKeyDialog(prompt)
    const pressed = await message(text, { title, kind, buttons: KEY_BUTTONS })
    if (pressed !== ACCEPT) return { refused: declinedText(prompt), error: true }
    try {
      await settingsApi.trustSftpHostKey(prompt)
    } catch (reason) {
      return { refused: `Ничего не отправлено: ключ сервера не сохранён. ${reason}`, error: true }
    }
  } finally {
    onAsking(false)
  }
  if (isPaused()) return { refused: 'Загрузка приостановлена', error: false }
  const second = await attempt()
  if ('value' in second) return second
  return {
    refused: `Подтверждённый ключ ${prompt.fingerprint} сохранён, но сервер показал другой: ${second.prompt.fingerprint}. Ничего не отправлено. Выясните причину, прежде чем повторять.`,
    error: true,
  }
}

/**
 * «Проверить SFTP», including the consent to the server's key.
 *
 * @returns The success message.
 * @throws The backend's message, or an `Error` saying why nothing was sent.
 */
export async function checkSftpWithConsent(): Promise<string> {
  const outcome = await withHostKeyConsent(async (): Promise<Attempt<string>> => {
    const check = await settingsApi.checkSftp()
    return check.kind === 'hostKey' ? { prompt: check.prompt } : { value: check.message }
  })
  if ('refused' in outcome) throw new Error(outcome.refused)
  return outcome.value
}
