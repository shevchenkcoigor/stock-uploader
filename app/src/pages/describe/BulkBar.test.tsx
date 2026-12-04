// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { BulkBar } from './BulkBar'

afterEach(cleanup)

function bar(marked: number) {
  const onApply = vi.fn()
  render(<BulkBar marked={marked} total={3} onToggleAll={() => undefined} onApply={onApply} showSelectAll={false} />)
  return onApply
}

describe('BulkBar', () => {
  test('sends the chosen AI ticks and nothing else', async () => {
    const onApply = bar(2)
    const user = userEvent.setup()
    await user.selectOptions(screen.getByLabelText('Generative AI'), 'off')
    await user.selectOptions(screen.getByLabelText('Вымышленные люди и объекты'), 'on')
    await user.click(screen.getByRole('button', { name: 'Пометить' }))
    expect(onApply).toHaveBeenCalledWith('', null, null, null, { generativeAi: false, fictional: true })
  })

  test('waits for two files', async () => {
    const onApply = bar(1)
    const user = userEvent.setup()
    expect((screen.getByLabelText('Generative AI') as HTMLSelectElement).disabled).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Пометить' }))
    expect(onApply).not.toHaveBeenCalled()
  })
})
