import { describe, expect, test } from 'vitest'
import { installConfirmText } from './claudeInstall'

const WEBVIEW2 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Edg/140.0'
const MACOS = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)'

describe('the install confirmation', () => {
  test('shows the PowerShell command on Windows', () => {
    const text = installConfirmText(WEBVIEW2)
    expect(text).toContain('irm https://claude.ai/install.ps1 | iex')
    expect(text).not.toContain('install.sh')
  })

  test.each([MACOS, LINUX])('shows the shell command elsewhere: %s', (userAgent) => {
    const text = installConfirmText(userAgent)
    expect(text).toContain('curl -fsSL https://claude.ai/install.sh | bash')
    expect(text).not.toContain('install.ps1')
  })
})
