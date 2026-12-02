import { useState } from 'react'
import { notificationApi } from '../lib/api'
import { Button, Section } from './form'

const DELAY_SECS = 5

const sentText = (): string =>
  `Отправлено системе в ${new Date().toLocaleTimeString('ru-RU', { hour12: false })}. Если баннера нет, причина в macOS: приложение на переднем плане (используйте кнопку «через ${DELAY_SECS} секунд» и переключитесь в другое приложение), включён Фокус / «Не беспокоить», или стиль уведомлений для Stock Uploader «None» (System Settings → Notifications).`

export function NotificationsSection() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')

  const show = async (delaySecs: number | undefined, before = '') => {
    setBusy(true)
    setError('')
    setInfo(before)
    try {
      await notificationApi.test(delaySecs)
      setInfo(sentText())
    } catch (reason) {
      setInfo('')
      setError(String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section title="Уведомления" hint="Показываются, когда заполнение портала закончено.">
      <p className="text-sm text-ink-muted">
        Статус разрешения на macOS недоступен приложению: проверьте System Settings → Notifications → Stock Uploader.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => void show(undefined)} disabled={busy}>
          Показать тестовое уведомление
        </Button>
        <Button onClick={() => void show(DELAY_SECS, `Уведомление придёт через ${DELAY_SECS} секунд`)} disabled={busy}>
          Показать через {DELAY_SECS} секунд
        </Button>
      </div>
      <p className="text-sm text-ink-muted">
        macOS не показывает баннер, пока приложение на переднем плане: нажмите и переключитесь в другое приложение.
      </p>
      {info && (
        <p aria-live="polite" className="select-text break-words text-sm text-ink-muted">
          {info}
        </p>
      )}
      {error && (
        <p aria-live="polite" className="select-text break-words text-sm text-danger">
          {error}
        </p>
      )}
    </Section>
  )
}
