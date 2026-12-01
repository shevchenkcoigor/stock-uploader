// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import FIXTURE from './__fixtures__/uploads-page.html?raw'
import { fillSelected, type FillOptions, type Timing } from './fill'
import { createPortal, install, type StockPortal } from './inject'

const FAST: Timing = { settleMs: 60, fictionalMs: 120, pollMs: 5 }
const OPTIONS: FillOptions = { category: 'People', generativeAi: true, fictional: true, save: false }

function el<T extends Element>(selector: string): T {
  const found = document.querySelector<T>(selector)
  if (!found) throw new Error(`fixture has no ${selector}`)
  return found
}

const select = () => el<HTMLSelectElement>('select[name="category"]')
const button = () => el<HTMLButtonElement>('button[data-t="content-tagger-category-select"]')
const ai = () => el<HTMLInputElement>('#content-tagger-generative-ai-checkbox')
const fictional = () => el<HTMLInputElement>('#content-tagger-generative-ai-property-release-checkbox')
function setSelect(value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  setter?.call(select(), value)
  select().dispatchEvent(new Event('change', { bubbles: true }))
}
const save = () => el<HTMLButtonElement>('button[data-t="save-work"]')

/** Behaves like the portal's React: the visible button follows the select. */
function followSelect(): void {
  select().addEventListener('change', () => {
    button().textContent = select().selectedOptions[0]?.text ?? ''
  })
}

async function fill(options: FillOptions = OPTIONS): Promise<string[]> {
  const steps: string[] = []
  await fillSelected(document, options, steps, FAST)
  return steps
}

describe('fillSelected', () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE
    ai().checked = false
    followSelect()
  })

  it('sets the category, ticks both boxes and leaves Save work alone by default', async () => {
    let saved = 0
    save().addEventListener('click', () => saved++)
    save().disabled = false
    const steps = await fill()
    expect(select().value).toBe('10683')
    expect(button().textContent).toBe('People')
    expect(ai().checked && fictional().checked).toBe(true)
    expect(saved).toBe(0)
    expect(steps[0]).toBe('категория: People')
  })

  it('does not click an already checked generative AI box', async () => {
    ai().checked = true
    let clicks = 0
    ai().addEventListener('click', () => clicks++)
    await fill()
    expect(clicks).toBe(0)
    expect(fictional().checked).toBe(true)
  })

  it('clicks Save work only when it is enabled', async () => {
    let saved = 0
    save().addEventListener('click', () => saved++)
    expect((await fill({ ...OPTIONS, save: true })).at(-1)).toMatch(/недоступна/)
    expect(saved).toBe(0)
    save().disabled = false
    await fill({ ...OPTIONS, save: true })
    expect(saved).toBe(1)
  })

  it('falls back to the visible list when the select does not take the value', async () => {
    // Like the portal's controlled field: the select snaps back until the choice comes from the visible list.
    let fromList = false
    select().addEventListener('change', () => {
      if (!fromList) select().value = '10001'
    })
    const list = document.createElement('div')
    list.setAttribute('role', 'listbox')
    list.innerHTML = '<div role="option">Animals</div><div role="option">People</div>'
    button().addEventListener('click', () => document.body.append(list))
    list.children[1].addEventListener('click', () => {
      fromList = true
      setSelect('10683')
      button().textContent = 'People'
      list.remove()
    })
    const steps = await fill()
    expect(steps[0]).toMatch(/через список/)
    expect(select().value).toBe('10683')
    expect(button().textContent).toBe('People')
  })

  it('fails when the select and the button label disagree', async () => {
    select().addEventListener('change', () => {
      button().textContent = 'Animals'
    })
    const list = document.createElement('div')
    list.setAttribute('role', 'listbox')
    list.innerHTML = '<div role="option">People</div>'
    button().addEventListener('click', () => document.body.append(list))
    await expect(fill()).rejects.toThrow(/категория не установилась/)
  })

  it('fails for an unknown category, a missing selection and a missing fictional box', async () => {
    await expect(fill({ ...OPTIONS, category: 'Nope' })).rejects.toThrow(/нет в списке/)
    document.querySelectorAll('[role="option"]').forEach((tile) => tile.setAttribute('aria-selected', 'false'))
    await expect(fill()).rejects.toThrow(/не выбран ни один файл/)
    document.body.innerHTML = FIXTURE
    followSelect()
    el('[data-t="content-tagger-generative-ai-property-release"]').remove()
    await expect(fill()).rejects.toThrow('нет элементов панели: fictional')
    ai().checked = false
    await expect(fill()).rejects.toThrow('флажок «People and Property are fictional» не появился')
  })

  it('fails on a page without the portal', async () => {
    document.body.innerHTML = '<p>hello</p>'
    await expect(fill()).rejects.toThrow(/не та страница/)
  })

  it('never clicks Submit or a delete button on any path', async () => {
    const forbidden = ['submit-moderation-button', 'delete-selected'].map((id) => {
      const spy = vi.fn()
      el(`[data-t="${id}"]`).addEventListener('click', spy)
      return spy
    })
    const allowed: string[] = []
    document.addEventListener(
      'click',
      (event) => {
        const target = (event.target as Element).closest('button')
        if (target) allowed.push(target.getAttribute('data-t') ?? '')
      },
      true,
    )
    save().disabled = false
    await fill({ ...OPTIONS, save: true })
    await fill({ ...OPTIONS, category: 'Animals', fictional: false })
    await fill({ ...OPTIONS, generativeAi: false, fictional: false })
    await expect(fill({ ...OPTIONS, category: 'Nope', save: true })).rejects.toThrow()
    for (const spy of forbidden) expect(spy).not.toHaveBeenCalled()
    expect(allowed).toEqual(['save-work'])
  })
})

async function settled(portal: StockPortal): Promise<{ status: string; steps: string[]; error?: string }> {
  await vi.waitFor(() => expect(JSON.parse(portal.state()).status).not.toBe('running'), { timeout: 5000, interval: 10 })
  return JSON.parse(portal.state())
}

describe('window.__stockPortal job', () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE
    ai().checked = false
    followSelect()
  })

  it('returns at once, then reports steps and the final status as JSON', async () => {
    const portal = createPortal(document)
    expect(JSON.parse(portal.state())).toEqual({ status: 'idle', steps: [] })
    portal.run(OPTIONS)
    expect(JSON.parse(portal.state()).status).toBe('running')
    const state = await settled(portal)
    expect(state.status).toBe('done')
    expect(state.steps.length).toBeGreaterThan(2)
  })

  it('reports an error with its message', async () => {
    document.body.innerHTML = '<p>x</p>'
    const portal = createPortal(document)
    portal.run(OPTIONS)
    const state = await settled(portal)
    expect(state.status).toBe('error')
    expect(state.error).toMatch(/не та страница/)
  })

  it('keeps the running job when the script is evaluated again', async () => {
    const target: { __stockPortal?: StockPortal } = {}
    install(target, document)
    const first = target.__stockPortal
    first?.run(OPTIONS)
    expect(JSON.parse(first?.state() ?? '{}').status).toBe('running')
    install(target, document)
    expect(target.__stockPortal).toBe(first)
    expect(JSON.parse(target.__stockPortal?.state() ?? '{}').status).toBe('running')
    expect((await settled(first as StockPortal)).status).toBe('done')
  })
})
