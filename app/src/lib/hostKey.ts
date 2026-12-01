// The user's consent to an unexpected SFTP server key: what the dialog says and the single retry after a "yes".
// The expected key is the one remembered earlier or, before that, the one built into the app for Adobe's server.
// A matching first key, and the first key of any other server, are remembered by the backend without asking.
import { message } from '@tauri-apps/plugin-dialog'
import { settingsApi, type HostKeyPrompt } from './api'

/** One try at an SFTP action: its value, or the unexpected server key that has to be accepted first. */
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

export function hostKeyDialog(prompt: HostKeyPrompt): { text: string; title: string; kind: 'error' } {
  return {
    title: 'ВНИМАНИЕ: неожиданный ключ SFTP-сервера',
    kind: 'error',
    text: [
      `Ключ сервера ${prompt.host}:${prompt.port} НЕ СОВПАДАЕТ с ожидаемым (запомненным раньше или встроенным в приложение). Это может значить, что сервер сменил ключ или что кто-то выдаёт себя за него, чтобы получить ваш пароль.`,
      '',
      `Тип ключа: ${prompt.keyType}`,
      `Ожидался: ${prompt.previousFingerprint}`,
      `Получен: ${prompt.fingerprint}`,
      '',
      'Принимать полученный ключ стоит, только если вы знаете, почему ключ сервера сменился, или подключаетесь из доверенной сети.',
      '',
      'Пароль пока не отправлен. Принять полученный ключ и продолжить?',
    ].join('\n'),
  }
}

const DECLINED = 'Ничего не отправлено: полученный ключ сервера не принят, ожидаемый ключ не изменён.'

interface ConsentOptions {
  /** True while nothing runs because the dialog is open or the key is being stored. */
  onAsking?: (asking: boolean) => void
  /** True when the user has paused the run: the key is still asked about, but the action is not retried. */
  isPaused?: () => boolean
}

/**
 * Runs an SFTP action. When the server shows an unexpected key, asks the user, stores the key and runs the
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
    if (pressed !== ACCEPT) return { refused: DECLINED, error: true }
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
 * «Проверить SFTP», including the consent to an unexpected server key.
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
