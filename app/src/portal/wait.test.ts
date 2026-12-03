// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { waitFor } from './wait'
import FIXTURE from './__fixtures__/uploads-page.html?raw'
import { findOnPage, selectIds } from './select'

it('findOnPage reads the footer that was queued behind a stall of the main thread', async () => {
  document.body.innerHTML = FIXTURE
  const footer = () => document.querySelector('[data-t="asset-sidebar-footer-file-ids"]') as HTMLElement
  const tiles = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
  tiles.forEach((t) => t.setAttribute('aria-selected', 'false'))
  footer().textContent = ''
  const names = ['1000000001', '1000000002']
  tiles.forEach((t, i) =>
    t.addEventListener('click', () => {
      tiles.forEach((o) => o.setAttribute('aria-selected', String(o === t)))
      footer().textContent = ''
      setTimeout(() => {
        footer().innerHTML = `File ID(s): ${names[i]}<span> - </span>Original name(s): n${i}.jpeg`
      }, 15)
      // a stall of the main thread (GC, busy page) while the poll waits
      setTimeout(() => {
        const end = Date.now() + 120
        while (Date.now() < end);
      }, 3)
    }),
  )
  const timing = { settleMs: 60, pollMs: 5 }
  const found = await findOnPage(document, ['n1.jpeg'], [], timing, new Map())
  await selectIds(document, [...found.idsByName.values()], [], timing, {})
  expect(tiles[1].getAttribute('aria-selected')).toBe('true')
})

/** Blocks the thread like a GC pause or a busy page would. */
const stall = (ms: number): void => {
  const end = Date.now() + ms
  while (Date.now() < end);
}

it('waitFor sees a change that was queued behind a stall which used up its deadline', async () => {
  let ready = false
  setTimeout(() => (ready = true), 10)
  setTimeout(() => stall(100), 2)
  expect(await waitFor(() => ready, 40, 5)).toBe(true)
})

it('waitFor still gives up when nothing ever changes', async () => {
  expect(await waitFor(() => false, 20, 5)).toBeNull()
})
