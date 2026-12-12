// Stands in for Adobe's uploads page: the structure of `src/portal/__fixtures__/uploads-page.html` (every selector
// of `src/portal/locate.ts`), but alive. Tiles select by click (a plain click replaces the selection, a modifier
// click adds), the side panel shows the chosen file's values, and Save work stores them on the server, so the
// page survives `location.reload()`. A file the portal "does not list yet" is simply not rendered as a tile.
// With the `paging` option of `reset` the list has several pages like the real one (paginator links with script
// handlers, tiles rendered after a short delay).
//
// The server runs in the test launcher; the app opens it through STOCK_E2E_PORTAL_URL. Specs steer it over
// plain HTTP (`/__control/...`), as they run in other processes.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { encode } from 'jpeg-js'

const FIRST_ID = 1000000001
export const portalFiles = [
  { id: FIRST_ID, name: 'first.jpg' },
  { id: FIRST_ID + 1, name: 'second.jpg' },
]

const FILLER_ID = 2000000001

const CATEGORIES = [
  'Animals',
  'Buildings and Architecture',
  'Business',
  'Drinks',
  'The Environment',
  'States of Mind',
  'Food',
  'Graphic Resources',
  'Hobbies and Leisure',
  'Industry',
  'Landscapes',
  'Lifestyle',
  'People',
  'Plants and Flowers',
  'Culture and Religion',
  'Science',
  'Social Issues',
  'Sports',
  'Technology',
  'Transport',
  'Travel',
]
const CATEGORY_BASE = 10001
const TYPES = ['Photos', 'Illustrations']

export interface Saved {
  names: string[]
  type: string
  category: string
  generativeAi: boolean
  fictional: boolean
  /** The answer to «Recognizable people or property?»; empty while there is none. */
  releases: string
}

interface Values {
  type: string
  category: string
  generativeAi: boolean
  fictional: boolean
  /** The answer to «Recognizable people or property?»; empty while there is none. */
  releases: string
}

interface Stored {
  id: number
  name: string
  values: Values
}

const pixel = Buffer.from(encode({ data: Buffer.from([200, 100, 50, 255]), width: 1, height: 1 }, 90).data)

// Obeys `goto` of a spec: the window is sent to another page and back. Shared by the uploads page and the elsewhere page.
const GOTO_SCRIPT = `
setInterval(async () => {
  const to = await (await fetch('/__control/pending-goto', { method: 'POST' })).json()
  if (to) location.href = to
}, 200)
`

const PAGE_SCRIPT = `
const files = FILES
const generation = GENERATION
const pageSize = PAGE_SIZE
const pagination = document.querySelector('[data-t="core-pagination"]')
const pageCount = Math.max(1, Math.ceil(files.length / pageSize))
let page = 1
const selected = []
const grid = document.querySelector('[data-t="assets-content-grid"]')
const footer = document.querySelector('[data-t="asset-sidebar-footer-file-ids"]')
const typeSelect = document.querySelector('select[name="contentType"]')
const categorySelect = document.querySelector('select[name="category"]')
const categoryButton = document.querySelector('[data-t="content-tagger-category-select"]')
const ai = document.getElementById('content-tagger-generative-ai-checkbox')
const fictional = document.getElementById('content-tagger-generative-ai-property-release-checkbox')
const save = document.querySelector('[data-t="save-work"]')
const releases = [...document.querySelectorAll('input[name="hasReleases"]')]
const nameOf = (id) => files.find((file) => file.id === id).name

function showCategory() {
  categoryButton.textContent = categorySelect.selectedOptions[0].text || 'Select a category'
}

function loadPanel() {
  const first = files.find((file) => file.id === selected[0])
  const values = first ? first.values : { type: 'Photos', category: '', generativeAi: false, fictional: false, releases: '' }
  typeSelect.value = [...typeSelect.options].find((option) => option.text === values.type).value
  categorySelect.value = [...categorySelect.options].find((option) => option.text === values.category).value
  ai.checked = values.generativeAi
  fictional.checked = values.fictional
  for (const radio of releases) radio.checked = radio.value === values.releases
  fictional.closest('[data-t="content-tagger-generative-ai-property-release"]').hidden = !ai.checked
  showCategory()
  save.disabled = true
}

function render() {
  for (const tile of grid.children) tile.setAttribute('aria-selected', String(selected.includes(Number(tile.dataset.id))))
  const ids = selected.join(', ')
  const names = selected.map(nameOf).join(', ')
  footer.firstChild.textContent = selected.length ? 'File ID(s): ' + ids : 'File ID(s): '
  footer.lastChild.textContent = selected.length ? 'Original name(s): ' + names : ''
}

function addTile(file) {
  const tile = document.createElement('div')
  tile.setAttribute('role', 'option')
  tile.setAttribute('aria-selected', 'false')
  tile.dataset.id = String(file.id)
  tile.innerHTML = '<div><img alt="thumbnail" src="/img/220_F_' + file.id + '_aaaaBBBBcccc.jpg"></div>'
  tile.addEventListener('click', (event) => {
    const add = event.metaKey || event.ctrlKey || event.shiftKey
    const at = selected.indexOf(file.id)
    if (add) {
      if (at >= 0) selected.splice(at, 1)
      else selected.push(file.id)
    } else {
      selected.splice(0, selected.length, file.id)
    }
    loadPanel()
    render()
  })
  grid.append(tile)
}

// the real paginator: <a> without href and with a script handler; Prev is absent on the first page, Next on the
// last, the current page has its own classes, only the first and last numbers and the neighbours are listed
function renderPaginator() {
  if (pageCount === 1) return
  const shown = []
  for (let number = 1; number <= pageCount; number++) {
    if (number === 1 || number === pageCount || Math.abs(number - page) <= 1) shown.push(number)
  }
  const link = (text, current) =>
    '<li><a class="' + (current ? 'blue bleu-de-france-text' : 'grey dove-text') + '">' + text + '</a></li>'
  pagination.innerHTML =
    '<form><ul class="the-paginator-list"><li>Go to Page</li><li><input name="searchPage"></li><li>|</li>' +
    (page > 1 ? link('Prev', false) : '') +
    shown.map((number) => link(number, number === page)).join('') +
    (page < pageCount ? link('Next', false) : '') +
    '</ul></form>'
}

// React renders the new page a little after the click: the grid is empty meanwhile, and the selection is gone
function openPage(target) {
  page = target
  selected.length = 0
  grid.replaceChildren()
  loadPanel()
  render()
  renderPaginator()
  setTimeout(() => {
    files.slice((page - 1) * pageSize, page * pageSize).forEach(addTile)
    render()
  }, 80)
}

pagination.addEventListener('click', (event) => {
  const link = event.target.closest('a')
  if (!link) return
  const text = link.textContent.trim()
  if (text === 'Next') openPage(page + 1)
  else if (text === 'Prev') openPage(page - 1)
  else if (/^[0-9]+$/.test(text)) openPage(Number(text))
})

files.slice(0, pageSize).forEach(addTile)
renderPaginator()

for (const option of TYPES_AND_CATEGORIES.types) typeSelect.add(new Option(option.text, option.value))
categorySelect.add(new Option('', ''))
for (const option of TYPES_AND_CATEGORIES.categories) categorySelect.add(new Option(option.text, option.value))

const changed = () => {
  save.disabled = selected.length === 0
  showCategory()
}
for (const control of [typeSelect, categorySelect, ai, fictional, ...releases]) control.addEventListener('change', changed)
ai.addEventListener('change', () => {
  fictional.closest('[data-t="content-tagger-generative-ai-property-release"]').hidden = !ai.checked
})

save.addEventListener('click', async () => {
  const values = {
    type: typeSelect.selectedOptions[0].text,
    category: categorySelect.selectedOptions[0].text,
    generativeAi: ai.checked,
    fictional: ai.checked && fictional.checked,
    releases: releases.find((radio) => radio.checked)?.value ?? '',
  }
  await fetch('/__control/save', { method: 'POST', body: JSON.stringify({ ids: selected, values }) })
  for (const id of selected) files.find((file) => file.id === id).values = values
  save.disabled = true
})

loadPanel()
render()
fetch('/__control/ready', { method: 'POST' })
// a reset from the spec reloads the page, which stands in for opening it fresh
setInterval(async () => {
  const now = await (await fetch('/__control/generation', { method: 'POST' })).json()
  if (now !== generation) location.reload()
}, 300)
`

// A page that is not the uploads page (another path, or another port: another origin for the app). It tells the
// spec it is shown, and only obeys `goto`.
const ELSEWHERE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Somewhere else</title></head><body><p>Not the uploads page</p><script>
fetch('/__control/elsewhere-ready', { method: 'POST' })
${GOTO_SCRIPT}</script></body></html>`

function page(shown: Stored[], generation: number, pageSize: number): string {
  const types = TYPES.map((text, index) => ({ text, value: String(index + 1) }))
  const categories = CATEGORIES.map((text, index) => ({ text, value: String(CATEGORY_BASE + index) }))
  const script = PAGE_SCRIPT.replace('FILES', JSON.stringify(shown)).replace('GENERATION', String(generation)).replace('PAGE_SIZE', String(pageSize)).replaceAll(
    'TYPES_AND_CATEGORIES',
    JSON.stringify({ types, categories }),
  )
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Fake contributor portal</title></head>
<body>
<div id="root">
  <label><input type="checkbox"><span></span><span>Select All</span></label>
  <div data-t="assets-content-grid" aria-multiselectable="true" role="listbox"></div>
  <div data-t="core-pagination"></div>
  <div data-t="content-side-panel">
    <select name="contentType"></select>
    <div data-t="content-tagger-category-wrapper">
      <select name="category" tabindex="-1"></select>
      <button type="button" data-t="content-tagger-category-select">Select a category</button>
    </div>
    <input type="checkbox" id="content-tagger-generative-ai-checkbox">
    <label for="content-tagger-generative-ai-checkbox">Created using generative AI tools</label>
    <div data-t="content-tagger-generative-ai-property-release" hidden>
      <input type="checkbox" id="content-tagger-generative-ai-property-release-checkbox">
      <label for="content-tagger-generative-ai-property-release-checkbox">People and Property are fictional</label>
    </div>
    <div data-t="content-tagger-releases-area">
      <div data-t="release-title">Recognizable people or property?</div>
      <label><input data-t="has-release-yes" type="radio" value="yes" name="hasReleases">Yes</label>
      <label><input data-t="has-release-no" type="radio" value="no" name="hasReleases">No</label>
    </div>
    <div data-t="asset-sidebar-footer-file-ids">File ID(s): <span> - </span>Original name(s): </div>
    <button type="button" data-t="save-work" disabled>Save work</button>
  </div>
  <button type="button" data-t="submit-moderation-button">Submit files</button>
  <button type="button" data-t="delete-selected">Delete</button>
</div>
<script>${script}${GOTO_SCRIPT}</script>
</body></html>`
}

export interface FakePortal {
  port: number
  /** A second server on another port of 127.0.0.1: another origin, so the app treats its pages as another site. */
  otherPort: number
  close(): Promise<void>
}

/** Listens on a free port of 127.0.0.1; the launcher hands the address to the app before it starts. */
export async function startFakePortal(): Promise<FakePortal> {
  const stored: Stored[] = portalFiles.map((file) => ({
    ...file,
    values: { type: 'Photos', category: '', generativeAi: false, fictional: false, releases: '' },
  }))
  let pageSize = 100 // the real portal shows 100 tiles per page; one page means no paginator in the fake
  let fillers: Stored[] = []
  let visible: string[] = []
  let later: string[] = []
  let loads = 0
  let generation = 0
  let ready = 0
  let saved: Saved[] = []
  let pendingGoto = ''
  let elsewhereReady = 0
  let otherPort = 0
  let delayMs = 0 // the next uploads page is answered this much later

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const body: Buffer[] = []
    request.on('data', (chunk: Buffer) => body.push(chunk))
    request.on('end', () => {
      const text = Buffer.concat(body).toString('utf8')
      const json = (value: unknown) => {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(value))
      }
      const fail = (status: number) => {
        response.statusCode = status
        response.end()
      }
      if (url.pathname === '/uploads' && request.method === 'GET') {
        loads += 1
        const names = loads === 1 ? visible : [...visible, ...later]
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        const html = page([...fillers, ...stored.filter((file) => names.includes(file.name))], generation, pageSize)
        setTimeout(() => response.end(html), delayMs)
        delayMs = 0
        return
      }
      if (url.pathname === '/somewhere-else' && request.method === 'GET') {
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.end(ELSEWHERE_PAGE)
        return
      }
      if (url.pathname.startsWith('/img/')) {
        response.setHeader('Content-Type', 'image/jpeg')
        response.end(pixel)
        return
      }
      // the control calls are POST only, and a body that is not what they expect is the caller's mistake
      if (!url.pathname.startsWith('/__control/') || request.method !== 'POST') return fail(404)
      try {
        switch (url.pathname) {
          case '/__control/slow-page': {
            delayMs = (JSON.parse(text) as { ms: number }).ms
            return json({})
          }
          case '/__control/reset': {
            const wanted = JSON.parse(text) as { visible: string[]; later: string[]; pageSize?: number; fillers?: number }
            ;({ visible, later } = wanted)
            pageSize = wanted.pageSize ?? 100
            // other people's files that come before ours in the list, so ours land on later pages
            fillers = Array.from({ length: wanted.fillers ?? 0 }, (_, index) => ({
              id: FILLER_ID + index,
              name: `filler-${index + 1}.jpg`,
              values: { type: 'Photos', category: '', generativeAi: false, fictional: false, releases: '' },
            }))
            loads = 0
            pendingGoto = ''
            elsewhereReady = 0
            ready = 0
            generation += 1
            saved = []
            for (const file of stored) file.values = { type: 'Photos', category: '', generativeAi: false, fictional: false, releases: '' }
            return json({})
          }
          case '/__control/save': {
            const { ids, values } = JSON.parse(text) as { ids: number[]; values: Values }
            const files = [...fillers, ...stored].filter((file) => ids.includes(file.id))
            files.forEach((file) => (file.values = values))
            saved.push({ names: files.map((file) => file.name).sort(), ...values })
            return json({})
          }
          case '/__control/goto': {
            pendingGoto = (JSON.parse(text) as { to: string }).to
            return json({})
          }
          case '/__control/pending-goto': {
            const to = pendingGoto
            pendingGoto = ''
            return json(to)
          }
          case '/__control/elsewhere-ready':
            elsewhereReady += 1
            return json({})
          case '/__control/ready':
            ready += 1
            return json({})
          case '/__control/generation':
            return json(generation)
          case '/__control/saved':
            return json({ saved, loads, ready, elsewhereReady, otherPort })
          default:
            return fail(404)
        }
      } catch {
        return fail(400)
      }
    })
  })
  // the elsewhere page of another origin: it shows the page, counts that it is shown and hands out `goto`
  const other: Server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    if (path === '/somewhere-else' && request.method === 'GET') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end(ELSEWHERE_PAGE)
    } else if (path === '/__control/elsewhere-ready' && request.method === 'POST') {
      elsewhereReady += 1
      response.end('{}')
    } else if (path === '/__control/pending-goto' && request.method === 'POST') {
      const to = pendingGoto
      pendingGoto = ''
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(to))
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  const listen = (target: Server) =>
    new Promise<number>((done, fail) => {
      target.once('error', fail)
      target.listen(0, '127.0.0.1', () => done((target.address() as AddressInfo).port))
    })
  const port = await listen(server)
  otherPort = await listen(other)
  const closeServer = (target: Server) =>
    new Promise<void>((done) => {
      target.close(() => done())
      target.closeAllConnections()
    })
  return {
    port,
    otherPort,
    close: async () => {
      await Promise.all([closeServer(server), closeServer(other)])
    },
  }
}

/** Steering from a spec (another process than the server). */
export function portalControl(port: number) {
  const call = async (path: string, body?: unknown) =>
    (await fetch(`http://127.0.0.1:${port}/__control/${path}`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    })) as Response
  return {
    /**
     * Tiles of `visible` are on the page now; those of `later` appear when the page is loaded again.
     * `paging` ({ pageSize, fillers }): `fillers` other files come before ours, `pageSize` tiles per page.
     */
    reset: async (visible: string[], later: string[] = [], paging?: { pageSize: number; fillers: number }) =>
      void (await call('reset', { visible, later, ...paging })),
    /** The next load of the uploads page is answered after `ms`. */
    slowPage: async (ms: number) => void (await call('slow-page', { ms })),
    /** The portal window (on the uploads page or the elsewhere page) navigates to `to` within a fraction of a second. */
    goto: async (to: string) => void (await call('goto', { to })),
    state: async () => (await (await call('saved')).json()) as { saved: Saved[]; loads: number; ready: number; elsewhereReady: number; otherPort: number },
  }
}
