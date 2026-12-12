// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import FIXTURE from './__fixtures__/uploads-page.html?raw'
import { fillSelected, type FillOptions, type Timing } from './fill'
import { createPortal, install, PORTAL_VERSION, type StockPortal } from './inject'
import type { CancelFlag } from './wait'

const FAST: Timing = { settleMs: 60, fictionalMs: 120, pollMs: 5, stableMs: 30, panelMs: 400 }
const OPTIONS: FillOptions = { category: 'People', contentType: 'photo', generativeAi: true, fictional: true, save: false, jobId: 'job-1' }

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
    expect(steps[0]).toBe('тип файла: Photos')
    expect(steps[1]).toBe('категория: People')
  })

  const contentType = () => el<HTMLSelectElement>('select[name="contentType"]')

  it('sets the File type before the category', async () => {
    const order: string[] = []
    contentType().addEventListener('change', () => order.push('type'))
    select().addEventListener('change', () => order.push('category'))
    const steps = await fill({ ...OPTIONS, contentType: 'illustration' })
    expect(contentType().value).toBe('2')
    expect(order).toEqual(['type', 'category'])
    expect(steps[0]).toBe('тип файла: Illustrations')
  })

  it('fails with expected vs actual when the portal does not keep the File type', async () => {
    contentType().addEventListener('change', () => setTimeout(() => (contentType().value = '1'), 0))
    await expect(fill({ ...OPTIONS, contentType: 'illustration' })).rejects.toThrow(/ожидалось: тип файла «Illustrations».*в портале: тип файла «Photos»/)
  })

  it('refills and reports the type when the portal changes it after the fill', async () => {
    let reverted = false
    select().addEventListener('change', () => {
      if (!reverted) {
        reverted = true
        setTimeout(() => (contentType().value = '1'), 10)
      }
    })
    const steps = await fill({ ...OPTIONS, contentType: 'illustration' })
    expect(contentType().value).toBe('2')
    expect(steps.some((step) => /проверка не прошла.*Photos/.test(step))).toBe(true)
  })

  describe('custom File type dropdown', () => {
    let list: HTMLElement
    const typeButton = () => el<HTMLButtonElement>('button[data-t="content-type-select"]')

    /** Like the real portal: a button with the value that opens a listbox; clicking an option changes the button. */
    function useDropdown(options: readonly string[] = ['Illustrations', 'Photos'], keep = true): void {
      el('select[name="contentType"]').replaceWith(
        Object.assign(document.createElement('button'), { type: 'button', textContent: 'Photos' }),
      )
      const button = el<HTMLButtonElement>('[data-t="content-side-panel"] > button')
      button.setAttribute('data-t', 'content-type-select')
      list = document.createElement('div')
      list.setAttribute('role', 'listbox')
      for (const name of options) {
        const option = document.createElement('div')
        option.setAttribute('role', 'option')
        option.textContent = name
        option.addEventListener('click', () => {
          if (keep) button.textContent = name
          list.remove()
        })
        list.append(option)
      }
      button.addEventListener('click', () => document.body.append(list))
    }

    it('opens the list, clicks the option and sets the type before the category', async () => {
      useDropdown()
      const order: string[] = []
      typeButton().addEventListener('click', () => order.push('type'))
      select().addEventListener('change', () => order.push('category'))
      const steps = await fill({ ...OPTIONS, contentType: 'illustration' })
      expect(typeButton().textContent).toBe('Illustrations')
      expect(order).toEqual(['type', 'category'])
      expect(steps[0]).toBe('тип файла: Illustrations')
    })

    it('does not open the list when the type is already right', async () => {
      useDropdown()
      let opened = 0
      typeButton().addEventListener('click', () => opened++)
      await fill()
      expect(opened).toBe(0)
    })

    it('fails when the list has no such option', async () => {
      useDropdown(['Photos'])
      await expect(fill({ ...OPTIONS, contentType: 'illustration' })).rejects.toThrow(/в списке типов файла нет «Illustrations»/)
    })

    it('fails with expected vs actual when the button does not change', async () => {
      useDropdown(['Illustrations', 'Photos'], false)
      await expect(fill({ ...OPTIONS, contentType: 'illustration' })).rejects.toThrow(/тип файла не установился: в портале «Photos»/)
    })

    it('reads the type back after the fill and after Save work', async () => {
      useDropdown()
      save().disabled = false
      save().addEventListener('click', () => {
        typeButton().textContent = 'Photos' // the portal resets it while saving
        save().disabled = true
      })
      await expect(fill({ ...OPTIONS, contentType: 'illustration', save: true })).rejects.toThrow(
        /после Save work.*ожидалось: тип файла «Illustrations».*в портале: тип файла «Photos»/,
      )
    })
  })

  it('reports expected vs actual, not a crash, when the type select vanishes after Save work', async () => {
    save().disabled = false
    save().addEventListener('click', () => {
      contentType().remove()
      save().disabled = true
    })
    await expect(fill({ ...OPTIONS, save: true })).rejects.toThrow(/после Save work.*ожидалось: тип файла «Photos».*в портале: тип файла «»/)
  })

  it('fails when the portal has no option for the type', async () => {
    contentType().querySelector('option[value="2"]')?.remove()
    await expect(fill({ ...OPTIONS, contentType: 'illustration' })).rejects.toThrow(/нет в списке/)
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
    save().addEventListener('click', () => {
      saved++
      save().disabled = true // like the portal: saving finishes and the button goes grey again
    })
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
    expect(steps.some((step) => /через список/.test(step))).toBe(true)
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

  it('waits for the panel to settle before filling, so a late server refill does not win', async () => {
    // right after the selection the portal re-fills the panel from the server
    setTimeout(() => {
      setSelect('10092')
      ai().checked = false
    }, 10)
    const steps = await fill()
    expect(select().value).toBe('10683')
    expect(ai().checked && fictional().checked).toBe(true)
    expect(steps.some((step) => /уже отмечено/.test(step))).toBe(false)
  })

  it('reads back, refills once when the portal overwrote a value, and then succeeds', async () => {
    let reverted = false
    ai().addEventListener('click', () => {
      if (reverted) return
      reverted = true
      // the server answer lands after our click and undoes it
      setTimeout(() => (ai().checked = false), 5)
    })
    const steps = await fill()
    expect(steps.some((step) => /заполняю ещё раз/.test(step))).toBe(true)
    expect(ai().checked && fictional().checked).toBe(true)
    expect(select().value).toBe('10683')
  })

  it('does not take a stalled thread for a settled panel: a refill queued behind the stall still counts', async () => {
    setTimeout(() => {
      const end = Date.now() + 100
      while (Date.now() < end);
    }, 2)
    setTimeout(() => {
      setSelect('10092')
      ai().checked = false
    }, 10)
    const steps = await fill()
    expect(select().value).toBe('10683')
    expect(ai().checked && fictional().checked).toBe(true)
    expect(steps.some((step) => /заполняю ещё раз/.test(step))).toBe(false)
  })

  it('fails with expected vs actual when the portal keeps the old value', async () => {
    select().addEventListener('change', () => {
      setTimeout(() => {
        setSelect('10235')
        button().textContent = 'The Environment'
      }, 5)
    })
    await expect(fill()).rejects.toThrow(/портал не принял значения\. ожидалось: .*категория «People».*в портале: .*категория «The Environment»/)
  })

  it('after Save work the selection collapsing to a subset is fine while the values are right', async () => {
    save().disabled = false
    save().addEventListener('click', () => {
      save().disabled = true
      // the portal keeps only the first file selected and shows only it
      el('[data-t="asset-sidebar-footer-file-ids"]').innerHTML = 'File ID(s): 1000000001<span> - </span>Original name(s): sample_one.jpeg'
    })
    // both files are selected before the save
    document.querySelectorAll('[role="option"]').forEach((tile) => tile.setAttribute('aria-selected', 'true'))
    el('[data-t="asset-sidebar-footer-file-ids"]').innerHTML =
      'File ID(s): 1000000001, 1000000002<span> - </span>Original name(s): sample_one.jpeg, sample_two.jpeg'
    const steps = await fill({ ...OPTIONS, save: true })
    expect(steps.at(-1)).toBe('после Save work в панели осталась часть файлов, значения проверены')
  })

  it('after Save work a subset with wrong values still fails', async () => {
    save().disabled = false
    save().addEventListener('click', () => {
      save().disabled = true
      setTimeout(() => {
        setSelect('10235')
        button().textContent = 'The Environment'
      }, 5)
    })
    await expect(fill({ ...OPTIONS, save: true })).rejects.toThrow(/после Save work портал показывает другое.*The Environment/)
  })

  it('after Save work a selection with other or no files is not rechecked but succeeds', async () => {
    save().disabled = false
    save().addEventListener('click', () => {
      save().disabled = true
      el('[data-t="asset-sidebar-footer-file-ids"]').textContent = ''
    })
    const steps = await fill({ ...OPTIONS, save: true })
    expect(steps.at(-1)).toBe('после Save work выбор изменился, значения не перепроверены')
  })

  it('treats a vanished Save work button as finished and skips the recheck', async () => {
    save().disabled = false
    save().addEventListener('click', () => {
      // the portal clears the selection and hides the panel after saving
      el('[data-t="content-side-panel"]').remove()
    })
    const steps = await fill({ ...OPTIONS, save: true })
    expect(steps.at(-2)).toBe('Save work нажата, сохранено')
    expect(steps.at(-1)).toBe('после Save work выбор изменился, значения не перепроверены')
  })

  it('fails when Save work never finishes', async () => {
    save().disabled = false
    await expect(fill({ ...OPTIONS, save: true })).rejects.toThrow(/Save work не завершилась/)
  })

  const releases = (value: 'yes' | 'no') => el<HTMLInputElement>(`[data-t="has-release-${value}"]`)

  it.each([true, false])('answers «No» to the releases question (generative AI %s)', async (generativeAi) => {
    releases('yes').checked = true
    await fill({ ...OPTIONS, generativeAi, fictional: false })
    expect(releases('no').checked).toBe(true)
    expect(releases('yes').checked).toBe(false)
  })

  it('skips the releases question silently when the portal does not ask it', async () => {
    el('[data-t="content-tagger-releases-area"]').remove()
    const steps = await fill()
    expect(steps.some((step) => /Recognizable/.test(step))).toBe(false)
    expect(steps.at(-1)).toBe('значения проверены после заполнения')
  })

  it('answers a releases question that appears with the AI tick, before Save work', async () => {
    const area = el('[data-t="content-tagger-releases-area"]')
    area.remove()
    ai().addEventListener('click', () => el('[data-t="content-side-panel"]').append(area))
    let answeredAtSave = false
    save().disabled = false
    save().addEventListener('click', () => {
      answeredAtSave = releases('no').checked
      save().disabled = true
    })
    await fill({ ...OPTIONS, save: true })
    expect(answeredAtSave).toBe(true)
  })

  it('verifies the releases answer: one that the portal drops is set again, then fails', async () => {
    releases('no').addEventListener('click', () => setTimeout(() => (releases('no').checked = false), 5))
    await expect(fill()).rejects.toThrow(/ожидалось: .*releases «No» да.*в портале: .*releases «No» нет/)
  })

  it('unticks generative AI when it was requested off', async () => {
    ai().checked = true
    await fill({ ...OPTIONS, generativeAi: false, fictional: false })
    expect(ai().checked).toBe(false)
  })

  it('fails when the footer shows other files than the selection', async () => {
    el('[data-t="asset-sidebar-footer-file-ids"]').textContent = 'File ID(s): 999<span> - </span>Original name(s): x.jpeg'
    await expect(fill()).rejects.toThrow(/показывает другие файлы/)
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
    save().addEventListener('click', () => (save().disabled = true))
    await fill({ ...OPTIONS, save: true })
    await fill({ ...OPTIONS, category: 'Animals', fictional: false })
    await fill({ ...OPTIONS, generativeAi: false, fictional: false })
    await expect(fill({ ...OPTIONS, category: 'Nope', save: true })).rejects.toThrow()
    for (const spy of forbidden) expect(spy).not.toHaveBeenCalled()
    expect(allowed).toEqual(['save-work'])
  })
})

async function settled(portal: StockPortal): Promise<{ status: string; steps: string[]; skipped: string[]; error?: string }> {
  await vi.waitFor(() => expect(JSON.parse(portal.state()).status).not.toBe('running'), { timeout: 5000, interval: 10 })
  return JSON.parse(portal.state())
}

describe('cancelling', () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE
    ai().checked = false
    followSelect()
  })

  const footer = () => el('[data-t="asset-sidebar-footer-file-ids"]')
  const GOOD_FOOTER = 'File ID(s): 1000000001<span> - </span>Original name(s): sample_one.jpeg'

  it('stops a job that is waiting for the panel, with the error «отменено»', async () => {
    footer().textContent = 'File ID(s): 999' // the panel never shows the selected file, so the job waits
    const portal = createPortal(document)
    portal.run(OPTIONS)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(JSON.parse(portal.state()).status).toBe('running')
    portal.cancel()
    const state = await settled(portal)
    expect(state).toMatchObject({ jobId: 'job-1', status: 'error', error: 'отменено' })
  })

  it('never clicks Save work once cancelled before it', async () => {
    let saved = 0
    save().disabled = false
    save().addEventListener('click', () => saved++)
    const flag: CancelFlag = { cancelled: false }
    // the cancel arrives while the category is being set, well before Save work
    select().addEventListener('change', () => (flag.cancelled = true))
    await expect(fillSelected(document, { ...OPTIONS, save: true }, [], { ...FAST, cancel: flag })).rejects.toThrow('отменено')
    expect(saved).toBe(0)
  })

  it('does not ignore run() while a job is running: the old one is cancelled and the new one has its own state', async () => {
    let saved = 0
    save().disabled = false
    save().addEventListener('click', () => {
      saved++
      save().disabled = true
    })
    footer().textContent = 'File ID(s): 999' // the first job hangs waiting for the panel
    const portal = createPortal(document)
    portal.run({ ...OPTIONS, jobId: 'first', save: true })
    await new Promise((resolve) => setTimeout(resolve, 30))
    footer().innerHTML = GOOD_FOOTER // the panel is fine for the second job
    portal.run({ ...OPTIONS, jobId: 'second', save: true })
    expect(JSON.parse(portal.state())).toMatchObject({ jobId: 'second', status: 'running', steps: [] })
    const state = await settled(portal)
    expect(state).toMatchObject({ jobId: 'second', status: 'done' })
    // only the second job saved
    expect(saved).toBe(1)
  })

  it('reports the jobId of the job it describes', async () => {
    const portal = createPortal(document)
    portal.run({ ...OPTIONS, jobId: 'abc' })
    expect(JSON.parse(portal.state()).jobId).toBe('abc')
    expect((await settled(portal)).status).toBe('done')
    expect(JSON.parse(portal.state()).jobId).toBe('abc')
  })
})

describe('window.__stockPortal job', () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE
    ai().checked = false
    followSelect()
  })

  it('returns at once, then reports steps and the final status as JSON', async () => {
    const portal = createPortal(document)
    expect(JSON.parse(portal.state())).toEqual({ jobId: '', status: 'idle', steps: [], skipped: [] })
    portal.run(OPTIONS)
    expect(JSON.parse(portal.state()).status).toBe('running')
    const state = await settled(portal)
    expect(state.status).toBe('done')
    expect(state.steps.length).toBeGreaterThan(2)
  })

  it('reports the skipped names in the state and an empty list otherwise', async () => {
    const portal = createPortal(document)
    portal.run(OPTIONS)
    expect((await settled(portal)).skipped).toEqual([])
    document.body.innerHTML = '<p>x</p>'
    portal.run({ ...OPTIONS, jobId: 'job-2', files: ['gone.jpeg'], skipMissing: true })
    const failed = await settled(portal)
    expect(failed.status).toBe('error')
    expect(failed.skipped).toEqual([])
  })

  it('reports an error with its message', async () => {
    document.body.innerHTML = '<p>x</p>'
    const portal = createPortal(document)
    portal.run(OPTIONS)
    const state = await settled(portal)
    expect(state.status).toBe('error')
    expect(state.error).toMatch(/не та страница/)
  })

  it('replaces an older or unversioned object that is not running, keeps one that is', () => {
    const old = { state: () => JSON.stringify({ status: 'idle', steps: [] }), run: () => undefined, cancel: () => undefined }
    const target: { __stockPortal?: StockPortal } = { __stockPortal: old as unknown as StockPortal }
    install(target, document)
    expect(target.__stockPortal).not.toBe(old)
    expect(target.__stockPortal?.version).toBe(PORTAL_VERSION)
    const stuck = { ...old, state: () => JSON.stringify({ status: 'running', steps: [] }) }
    const busy: { __stockPortal?: StockPortal } = { __stockPortal: stuck as unknown as StockPortal }
    install(busy, document)
    expect(busy.__stockPortal).toBe(stuck)
    const broken: { __stockPortal?: StockPortal } = { __stockPortal: {} as StockPortal }
    install(broken, document)
    expect(broken.__stockPortal?.version).toBe(PORTAL_VERSION)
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
