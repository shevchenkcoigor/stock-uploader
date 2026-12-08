// What the «Установить Claude» confirmation says. The command must be the one the backend runs on that system.

const UNIX_COMMAND = 'curl -fsSL https://claude.ai/install.sh | bash'
const WINDOWS_COMMAND = 'irm https://claude.ai/install.ps1 | iex'

/** The confirmation text for the system the window runs on; WebView2 names Windows in its user agent. */
export function installConfirmText(userAgent: string): string {
  const command = userAgent.includes('Windows') ? `${WINDOWS_COMMAND} (в PowerShell)` : UNIX_COMMAND
  return `Будет скачан и запущен официальный установщик: ${command}. Он ставит Claude Code в вашу папку пользователя.`
}
