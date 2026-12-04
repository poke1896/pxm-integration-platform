import { barcodeSvg } from './barcode.js'

// ---------------------------------------------------------------- tiny helpers

type Json = Record<string, unknown>
interface Readiness { channel: string; ready: boolean; score: number; missing: string[]; problems: string[] }
interface ProductView {
  id: string
  sku: string
  parentId: string | null
  state: string
  version: number
  values: Json
  resolved: { locale: string; values: Json; formulaErrors?: Json }
  readiness: Readiness[]
  nextStates: string[]
}
interface Meta {
  properties: { id: string; label: string; group: string; formula?: string; type: string; localized?: boolean; options?: string[]; maxLength?: number }[]
  channels: { id: string; name: string }[]
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}

const state = {
  key: 'demo-editor',
  locale: 'es-CR',
  category: '',
  q: '',
  cursor: null as string | null,
  meta: null as Meta | null,
  products: [] as ProductView[],
}

async function api<T = Json>(path: string, init: { method?: string; body?: unknown; key?: string; type?: string } = {}): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { authorization: `Bearer ${init.key ?? state.key}` }
  let body: string | undefined
  if (init.body !== undefined) {
    headers['content-type'] = init.type ?? 'application/json'
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
  }
  const res = await fetch(path, { method: init.method ?? 'GET', headers, body: body ?? null })
  const text = await res.text()
  let parsed: unknown = text
  try {
    parsed = JSON.parse(text)
  } catch {
    /* text body */
  }
  return { status: res.status, body: parsed as T }
}

let toastTimer = 0
function toast(message: string, kind: 'ok' | 'error' = 'ok') {
  const t = $('#toast')
  t.textContent = message
  t.dataset.kind = kind
  t.classList.add('toast--on')
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => t.classList.remove('toast--on'), 4200)
}

const problemText = (b: unknown) => {
  const p = b as { title?: string; detail?: string; errors?: { property?: string; message?: string }[] }
  const errs = p.errors?.map((e) => `${e.property ?? ''} ${e.message ?? ''}`.trim()).join('; ')
  return [p.title, p.detail, errs].filter(Boolean).join(': ')
}

const colones = (n: unknown) => (typeof n === 'number' ? `₡${Math.round(n).toLocaleString('es-CR')}` : '—')
const STATE_NAMES: Record<string, string> = { draft: 'Draft', enrichment: 'Enrichment', review: 'In review', approved: 'Approved', published: 'Published', archived: 'Archived' }
const CATEGORY_NAMES: Record<string, string> = { dairy: 'Dairy', bakery: 'Bakery', beverages: 'Beverages', produce: 'Produce', pantry: 'Pantry', snacks: 'Snacks', frozen: 'Frozen', household: 'Household', personal_care: 'Personal care' }

// ---------------------------------------------------------------- aisles

function renderAisles() {
  const list = $('#aisles')
  list.replaceChildren()
  const all = [['', 'All aisles'], ...Object.entries(CATEGORY_NAMES)]
  all.forEach(([id, name], i) => {
    const li = el('li')
    const b = el('button', 'aisle')
    b.type = 'button'
    b.dataset.category = id
    b.setAttribute('aria-pressed', String(state.category === id))
    const num = el('span', 'aisle__num', i === 0 ? '*' : String(i))
    num.setAttribute('aria-hidden', 'true')
    b.append(num, el('span', 'aisle__name', name))
    b.addEventListener('click', () => {
      state.category = id ?? ''
      $('#shelf-title').textContent = name ?? ''
      renderAisles()
      void loadShelf(true)
    })
    li.append(b)
    list.append(li)
  })
}

// ---------------------------------------------------------------- shelf labels

function label(p: ProductView): HTMLLIElement {
  const v = p.resolved.values
  const li = el('li', 'tag-wrap')
  const tag = el('button', `tag tag--${p.state}${v.on_promotion ? ' tag--promo' : ''}`)
  tag.type = 'button'
  tag.setAttribute('aria-label', `${String(v.display_title ?? p.sku)}, ${colones(v.price_with_tax)}, ${STATE_NAMES[p.state] ?? p.state}`)

  const top = el('div', 'tag__top')
  top.append(el('span', 'tag__brand', String(v.brand ?? '')), el('span', `tag__state tag__state--${p.state}`, STATE_NAMES[p.state] ?? p.state))
  const name = el('p', 'tag__name', `${String(v.name ?? p.sku)}${v.flavor ? ` ${String(v.flavor)}` : ''}`)
  const size = el('p', 'tag__size', v.net_content ? `${String(v.net_content)} ${String(v.unit_of_measure ?? '')}` : '')

  const price = el('p', 'tag__price')
  const amount = typeof v.price_with_tax === 'number' ? Math.round(v.price_with_tax).toLocaleString('es-CR') : '—'
  price.append(el('span', 'tag__currency', '₡'), el('span', 'tag__amount', amount))

  const unit = el('p', 'tag__unit', typeof v.unit_price === 'number' ? `${colones(v.unit_price)} per 100 ${v.unit_of_measure === 'kg' || v.unit_of_measure === 'g' ? 'g' : 'ml'}` : 'IVA included')

  const foot = el('div', 'tag__foot')
  const code = typeof v.gtin === 'string' ? barcodeSvg(v.gtin) : null
  if (code) foot.append(code)
  else foot.append(el('span', 'tag__nogtin', 'No GTIN yet'))
  const stamps = el('div', 'tag__stamps')
  for (const r of p.readiness) {
    const s = el('span', `stamp ${r.ready ? 'stamp--ok' : 'stamp--no'}`, `${r.channel === 'webstore' ? 'Web' : 'Mkt'} ${r.score}%`)
    s.title = r.ready ? `Ready for ${r.channel}` : `Missing for ${r.channel}: ${[...r.missing, ...r.problems].join(', ')}`
    stamps.append(s)
  }
  foot.append(stamps)

  if (v.on_promotion) tag.append(el('span', 'tag__ribbon', 'Promo'))
  if (v.availability === 'out_of_stock') tag.append(el('span', 'tag__soldout', 'Out of stock'))
  tag.append(top, name, size, price, unit, foot)
  tag.addEventListener('click', () => void openDetail(p.id))
  li.append(tag)
  return li
}

async function loadShelf(reset: boolean) {
  if (reset) {
    state.cursor = null
    state.products = []
    $('#labels').replaceChildren()
  }
  const params = new URLSearchParams({ limit: '48', locale: state.locale })
  if (state.category) params.set('category', state.category)
  if (state.q) params.set('q', state.q)
  if (state.cursor) params.set('cursor', state.cursor)
  const { status, body } = await api<{ items: ProductView[]; page: { total: number; nextCursor: string | null } }>(`/api/v1/products?${params.toString()}`, { key: 'demo-readonly' })
  if (status !== 200) return toast(`Could not load products: ${problemText(body)}`, 'error')
  const variants = body.items.filter((p) => p.parentId !== null)
  state.products.push(...variants)
  const frag = document.createDocumentFragment()
  const nodes = variants.map((p) => label(p))
  nodes.forEach((n) => frag.append(n))
  $('#labels').append(frag)
  state.cursor = body.page.nextCursor
  const more = $('#more')
  more.hidden = !state.cursor
  more.textContent = state.cursor ? 'Show more products' : ''
  $('#shelf-count').textContent = `Showing ${state.products.length.toLocaleString('en-US')} products. The catalog has ${body.page.total.toLocaleString('en-US')} records, counting families and variants.`
  if (reset && variants.length === 0) $('#labels').append(el('li', 'shelf__empty', 'Nothing on this shelf. Try another aisle or clear the search.'))
  if (!reset && nodes[0]) {
    // Bring the first new label into view so the change is visible.
    nodes[0].scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
    nodes[0].querySelector('button')?.focus({ preventScroll: true })
    toast(`Loaded ${nodes.length} more products`)
  }
}

// ---------------------------------------------------------------- product detail

function definitionList(rows: [string, string | Node][]) {
  const dl = el('dl', 'kv')
  for (const [k, v] of rows) {
    const dd = el('dd')
    dd.append(v)
    dl.append(el('dt', '', k), dd)
  }
  return dl
}

const fmt = (v: unknown): string => {
  if (v === null || v === undefined || v === '') return '—'
  if (Array.isArray(v)) return v.join(', ')
  if (typeof v === 'object') return Object.entries(v as Json).map(([k, x]) => `${k}: ${String(x)}`).join(' / ')
  return String(v)
}

async function openDetail(id: string) {
  const dlg = $('#detail') as HTMLDialogElement
  const body = $('#detail-body')
  const [{ body: p, status }, hist] = await Promise.all([
    api<ProductView>(`/api/v1/products/${id}?locale=${state.locale}`, { key: 'demo-readonly' }),
    api<{ items: { at: string; actor: string; action: string; detail?: Json }[] }>(`/api/v1/products/${id}/history`, { key: 'demo-readonly' }),
  ])
  if (status !== 200) return toast(`Could not open product: ${problemText(p)}`, 'error')
  const meta = state.meta
  body.replaceChildren()

  const head = el('header', 'detail__head')
  const title = el('h2', '', String(p.resolved.values.display_title ?? p.sku))
  title.id = 'detail-title'
  const close = el('button', 'detail__close', 'Close')
  close.type = 'button'
  close.addEventListener('click', () => dlg.close())
  head.append(title, close)
  body.append(head, el('p', 'detail__sku', `SKU ${p.sku}, version ${p.version}${p.parentId ? `, variant of ${p.parentId}` : ''}`))

  // workflow
  const flow = el('section', 'flow')
  flow.append(el('h3', '', 'Workflow'))
  const steps = el('ol', 'flow__steps')
  const order = ['draft', 'enrichment', 'review', 'approved', 'published']
  const at = order.indexOf(p.state)
  order.forEach((s, i) => {
    const li = el('li', i < at ? 'done' : i === at ? 'current' : '', STATE_NAMES[s])
    if (i === at) li.setAttribute('aria-current', 'step')
    steps.append(li)
  })
  flow.append(steps)
  const moves = el('div', 'flow__moves')
  for (const to of p.nextStates.filter((s) => s !== 'archived')) {
    const b = el('button', 'btn btn--small', to === 'enrichment' && p.state === 'review' ? 'Send back to editor' : `Move to ${STATE_NAMES[to]}`)
    b.type = 'button'
    b.addEventListener('click', async () => {
      const comment = to === 'enrichment' && p.state === 'review' ? window.prompt('What should the editor fix?') ?? '' : undefined
      const r = await api<ProductView>(`/api/v1/products/${p.id}/transitions`, { method: 'POST', body: { to, ...(comment ? { comment } : {}) } })
      if (r.status === 200) {
        toast(`Moved to ${STATE_NAMES[to]}`)
        await openDetail(p.id)
        void refreshReceipt()
        void loadShelf(true)
      } else toast(problemText(r.body), 'error')
    })
    moves.append(b)
  }
  if (!moves.childElementCount) moves.append(el('p', 'flow__note', p.state === 'published' ? 'Live on the channels. Editing it sends it back to review.' : 'No moves available from here.'))
  flow.append(moves, el('p', 'hint', 'Switch who you act as at the top: the reviewer approves, the publisher publishes, and the person who sent it to review cannot approve it.'))
  body.append(flow)

  // readiness
  const ready = el('section', 'ready')
  ready.append(el('h3', '', 'Channel readiness'))
  for (const r of p.readiness) {
    const row = el('div', `ready__row ${r.ready ? 'is-ready' : ''}`)
    const bar = el('div', 'meter')
    const fill = el('span', 'meter__fill')
    fill.style.width = `${r.score}%`
    bar.append(fill)
    const name = meta?.channels.find((c) => c.id === r.channel)?.name ?? r.channel
    row.append(el('strong', '', name), bar, el('span', 'ready__score', `${r.score}%`))
    ready.append(row)
    if (r.missing.length || r.problems.length) {
      const list = el('ul', 'ready__gaps')
      for (const m of r.missing) {
        const cut = m.indexOf(' (')
        const prop = cut < 0 ? m : m.slice(0, cut)
        const loc = cut < 0 ? undefined : m.slice(cut + 2, -1)
        const li = el('li')
        li.append(`Missing ${humanField(prop, loc)}`)
        const isPhoto = prop === 'main_image' || prop === 'gallery'
        const fix = el('button', 'linklike', isPhoto ? 'Add it from the DAM' : 'Fix')
        fix.type = 'button'
        fix.addEventListener('click', () => (isPhoto ? void damPhoto(p.sku, p.id, prop === 'main_image' ? 'main' : 'gallery') : focusEditor(prop, loc)))
        li.append(' ', fix)
        list.append(li)
      }
      for (const prob of r.problems) {
        const li = el('li', '', humanProblem(prob))
        if (/image/.test(prob)) {
          const add = el('button', 'linklike', 'Add a photo from the DAM')
          add.type = 'button'
          add.addEventListener('click', () => void damPhoto(p.sku, p.id, p.values.main_image ? 'gallery' : 'main'))
          li.append(' ', add)
        }
        list.append(li)
      }
      ready.append(list)
    }
  }
  body.append(ready)

  // values grouped by the data model
  const data = el('section', 'values')
  data.append(el('h3', '', 'Product data'))
  const groups = new Map<string, [string, string | Node][]>()
  for (const def of meta?.properties ?? []) {
    const shown = def.id === 'main_image' || def.id === 'gallery' ? p.values[def.id] ?? p.resolved.values[def.id] : p.resolved.values[def.id]
    const cell = document.createDocumentFragment()
    cell.append(fmt(shown))
    if (def.formula) cell.append(el('code', '', def.formula))
    else if (p.parentId && p.values[def.id] === undefined && shown !== null && shown !== undefined) cell.append(' ', el('span', 'inherited', '(from family)'))
    const rows = groups.get(def.group) ?? []
    rows.push([def.formula ? `${def.label}, computed` : def.label, cell])
    groups.set(def.group, rows)
  }
  for (const [g, rows] of groups) {
    const box = el('div', 'values__group')
    box.append(el('h4', '', g.charAt(0).toUpperCase() + g.slice(1)), definitionList(rows))
    data.append(box)
  }
  body.append(data)

  // quick edit + AI
  const edit = el('section', 'edit')
  edit.append(el('h3', '', 'Edit and enrich'))
  const form = el('form', 'edit__form')
  const priceIn = el('input')
  priceIn.type = 'number'
  priceIn.min = '0'
  priceIn.value = String(p.values.price ?? '')
  priceIn.id = 'edit-price'
  const stockIn = el('input')
  stockIn.type = 'number'
  stockIn.min = '0'
  stockIn.value = String(p.values.stock ?? '')
  stockIn.id = 'edit-stock'
  const l1 = el('label', '', 'Price before IVA (₡)')
  l1.htmlFor = 'edit-price'
  const l2 = el('label', '', 'Stock units')
  l2.htmlFor = 'edit-stock'
  const save = el('button', 'btn btn--ink btn--small', 'Save changes')
  save.type = 'submit'
  form.append(l1, priceIn, l2, stockIn, save)
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const values: Json = {}
    if (priceIn.value !== '') values.price = Number(priceIn.value)
    if (stockIn.value !== '') values.stock = Number(stockIn.value)
    const res = await fetch(`/api/v1/products/${p.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json', 'if-match': `W/"${p.id}-v${p.version}"` },
      body: JSON.stringify(values),
    })
    const out = (await res.json()) as unknown
    if (res.ok) {
      toast('Saved. Formulas and readiness recalculated.')
      await openDetail(p.id)
      void refreshReceipt()
      void loadShelf(true)
    } else toast(problemText(out), 'error')
  })
  edit.append(fieldEditor(p))
  const ai = el('button', 'btn btn--small', `Draft copy with AI (${state.locale})`)
  ai.type = 'button'
  ai.addEventListener('click', async () => {
    const r = await api<{ id: string; copy: { description: string; bullet_features: string }; provider: string }>('/api/v1/ai/suggestions', { method: 'POST', body: { productId: p.id, locale: state.locale } })
    if (r.status !== 201) return toast(problemText(r.body), 'error')
    const box = el('div', 'suggestion')
    box.append(el('p', 'suggestion__meta', `Suggested by ${r.body.provider}. Checked for invented numbers, health claims and brand. Not saved until someone approves it.`), el('p', '', r.body.copy.description), el('p', 'suggestion__bullets', r.body.copy.bullet_features))
    const approve = el('button', 'btn btn--ink btn--small', 'Approve and save')
    approve.type = 'button'
    approve.addEventListener('click', async () => {
      const d = await api(`/api/v1/ai/suggestions/${r.body.id}/decision`, { method: 'POST', body: { decision: 'approve' } })
      if (d.status === 200) {
        toast('Copy approved and saved')
        await openDetail(p.id)
        void refreshReceipt()
      } else toast(problemText(d.body), 'error')
    })
    box.append(approve)
    edit.append(box)
  })
  edit.append(form, ai)
  body.append(edit)

  // history
  const histSec = el('section', 'history')
  histSec.append(el('h3', '', 'Audit trail'))
  const ul = el('ol', 'history__list')
  for (const h of hist.body.items.slice(-12).reverse()) {
    const detail = h.detail ? ` ${fmt(h.detail.changed ?? `${String(h.detail.from ?? '')} to ${String(h.detail.to ?? '')}`)}` : ''
    ul.append(el('li', '', `${new Date(h.at).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' })}  ${h.actor} ${h.action.replace('_', ' ')}${detail}`))
  }
  histSec.append(ul)
  body.append(histSec)

  if (!dlg.open) dlg.showModal()
}


// ---------------------------------------------------------------- field editing helpers

const LANG: Record<string, string> = { 'es-CR': 'Spanish', 'en-US': 'English' }

function humanField(prop: string, locale?: string) {
  const def = state.meta?.properties.find((d) => d.id === prop)
  const label = (def?.label ?? prop).toLowerCase()
  return locale ? `${label} (${LANG[locale] ?? locale})` : label
}

function humanProblem(prob: string) {
  const img = /needs at least (\d+) image\(s\), has (\d+)/.exec(prob)
  if (img) return `Needs at least ${img[1]} ${img[1] === '1' ? 'photo' : 'photos'}, has ${img[2]}.`
  const title = /title is (\d+) characters \(max (\d+)\)/.exec(prob)
  if (title) return `Title is ${title[1]} characters; this channel allows ${title[2]}.`
  return prob
}

function focusEditor(prop: string, locale?: string) {
  const sel = document.getElementById('field-prop') as HTMLSelectElement | null
  if (!sel) return
  sel.value = prop
  const loc = document.getElementById('field-locale') as HTMLSelectElement | null
  if (loc && locale) loc.value = locale
  sel.dispatchEvent(new Event('change'))
  const input = document.getElementById('field-value')
  input?.scrollIntoView({ block: 'center' })
  input?.focus()
}

async function damPhoto(sku: string, id: string, role: 'main' | 'gallery') {
  const r = await api('/sandbox/dam/publish', { method: 'POST', body: { sku, role } })
  if (r.status === 201) {
    toast('The DAM sent a signed webhook; the photo was verified and linked')
    await openDetail(id)
    void refreshReceipt()
    void loadShelf(true)
  } else toast(problemText(r.body), 'error')
}

/** Edit any writable property of the data model, with the right input for its type. */
function fieldEditor(p: ProductView): HTMLFormElement {
  const form = el('form', 'field-editor')
  const editable = (state.meta?.properties ?? []).filter((d) => !d.formula && d.type !== 'asset')
  const propLabel = el('label', '', 'Field')
  propLabel.htmlFor = 'field-prop'
  const sel = el('select')
  sel.id = 'field-prop'
  for (const d of editable) {
    const o = el('option', '', d.label)
    o.value = d.id
    sel.append(o)
  }
  const locLabel = el('label', '', 'Language')
  locLabel.htmlFor = 'field-locale'
  const loc = el('select')
  loc.id = 'field-locale'
  for (const [v, t] of Object.entries(LANG)) {
    const o = el('option', '', t)
    o.value = v
    loc.append(o)
  }
  const valueLabel = el('label', '', 'Value')
  valueLabel.htmlFor = 'field-value'
  const slot = el('div', 'field-editor__slot')
  const save = el('button', 'btn btn--ink btn--small', 'Save field')
  save.type = 'submit'

  const current = (id: string, locale: string): string => {
    const v = p.values[id]
    if (v && typeof v === 'object' && !Array.isArray(v)) return String((v as Json)[locale] ?? '')
    return v === undefined || v === null ? '' : String(v)
  }
  const render = () => {
    const def = editable.find((d) => d.id === sel.value)
    locLabel.hidden = !def?.localized
    loc.hidden = !def?.localized
    let input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    if (def?.type === 'enum' || def?.type === 'boolean') {
      const s2 = el('select')
      for (const opt of def.type === 'boolean' ? ['true', 'false'] : (def.options ?? [])) {
        const o = el('option', '', opt)
        o.value = opt
        s2.append(o)
      }
      input = s2
    } else if (def?.type === 'rich_text' || (def?.maxLength ?? 0) > 200) {
      const t = el('textarea')
      t.rows = 3
      input = t
    } else {
      const i = el('input')
      i.type = def?.type === 'number' ? 'number' : 'text'
      input = i
    }
    input.id = 'field-value'
    input.value = current(sel.value, loc.value)
    slot.replaceChildren(input)
  }
  sel.addEventListener('change', render)
  loc.addEventListener('change', render)
  render()

  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const def = editable.find((d) => d.id === sel.value)
    if (!def) return
    const raw = (document.getElementById('field-value') as HTMLInputElement).value
    let value: unknown = raw
    if (def.type === 'number') value = raw === '' ? null : Number(raw)
    else if (def.type === 'boolean') value = raw === 'true'
    else if (raw === '') value = null
    else if (def.localized) value = { [loc.value]: raw }
    const res = await fetch(`/api/v1/products/${p.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json', 'if-match': `W/"${p.id}-v${p.version}"` },
      body: JSON.stringify({ [def.id]: value }),
    })
    const out = (await res.json()) as unknown
    if (res.ok) {
      toast(`Saved ${humanField(def.id, def.localized ? loc.value : undefined)}. Readiness recalculated.`)
      await openDetail(p.id)
      void refreshReceipt()
      void loadShelf(true)
    } else toast(problemText(out), 'error')
  })
  form.append(propLabel, sel, locLabel, loc, valueLabel, slot, save)
  return form
}

// ---------------------------------------------------------------- receipt (webhooks)

async function refreshReceipt() {
  const { body } = await api<{ items: { receivedAt: string; eventId: string | null; type: string; signatureValid: boolean; duplicate: boolean }[] }>('/sandbox/receiver/events?limit=40')
  const list = $('#receipt')
  list.replaceChildren()
  if (!body.items.length) {
    list.append(el('li', 'receipt__empty', 'No events yet. Edit a price, move a product through the workflow or import the ERP file and watch them print here.'))
    return
  }
  for (const e of body.items) {
    const li = el('li', 'receipt__line')
    const time = new Date(e.receivedAt).toLocaleTimeString('en-GB')
    li.append(el('span', 'receipt__time', time), el('span', 'receipt__type', e.type), el('span', e.signatureValid ? 'receipt__ok' : 'receipt__bad', e.signatureValid ? 'HMAC OK' : 'REJECTED'))
    li.title = e.eventId ?? ''
    list.append(li)
  }
}

// ---------------------------------------------------------------- ERP import

async function openErp() {
  const dlg = $('#erp') as HTMLDialogElement
  const body = $('#erp-body')
  const sample = await fetch('/api/v1/imports/erp/sample').then((r) => r.text())
  body.replaceChildren()
  const head = el('header', 'detail__head')
  const t = el('h2', '', 'Import from the ERP')
  t.id = 'erp-title'
  const close = el('button', 'detail__close', 'Close')
  close.type = 'button'
  close.addEventListener('click', () => dlg.close())
  head.append(t, close)
  const intro = el('p', '', 'A material master file in SAP style. It is mapped to the catalog model, validated record by record and matched by material number, so sending it twice creates nothing new.')
  const ta = el('textarea', 'xml')
  ta.value = sample
  ta.rows = 14
  ta.spellcheck = false
  ta.setAttribute('aria-label', 'ERP XML')
  const run = el('button', 'btn btn--ink', 'Send to the platform')
  run.type = 'button'
  const out = el('div', 'erp__report')
  run.addEventListener('click', async () => {
    const r = await api<{ created: number; updated: number; unchanged: number; failed: number; errors: { matnr: string; problems: string[] }[] }>('/api/v1/imports/erp', { method: 'POST', body: ta.value, type: 'application/xml', key: 'demo-integration' })
    out.replaceChildren()
    if (r.status >= 400 && !('created' in (r.body as object))) {
      out.append(el('p', 'erp__error', problemText(r.body)))
      return
    }
    out.append(
      definitionList([
        ['Created', String(r.body.created)],
        ['Updated', String(r.body.updated)],
        ['Unchanged (already up to date)', String(r.body.unchanged)],
        ['Rejected', String(r.body.failed)],
      ]),
    )
    for (const e of r.body.errors) out.append(el('p', 'erp__error', `${e.matnr}: ${e.problems.join('; ')}`))
    void refreshReceipt()
    void loadShelf(true)
  })
  body.append(head, intro, ta, run, out)
  dlg.showModal()
}

// ---------------------------------------------------------------- GraphQL

const PRESETS: Record<string, string> = {
  coffee: `{
  products(q: "café", onlyParents: true, first: 3) {
    items {
      sku
      variants {
        sku
        state
        resolved(locale: en_US)
        readiness { channel score missing }
      }
    }
  }
}`,
  gaps: `{
  products(category: "snacks", first: 30) {
    items {
      sku
      state
      parentId
      resolved(locale: en_US)
      readiness { channel ready score missing problems }
    }
  }
}`,
  review: `{
  products(state: review, first: 20) {
    total
    items {
      sku
      state
      resolved
      readiness { channel score }
    }
  }
}`,
}

interface GqlProduct {
  sku?: string
  state?: string
  parentId?: string | null
  resolved?: Record<string, unknown>
  readiness?: { channel: string; score: number; ready?: boolean; missing?: string[]; problems?: string[] }[]
  variants?: GqlProduct[]
}

/** Turns any products/product answer into rows a person can read. */
function gqlRows(data: unknown): { family: string; p: GqlProduct }[] {
  const rows: { family: string; p: GqlProduct }[] = []
  const add = (p: GqlProduct, family = '') => {
    if (p.variants?.length) p.variants.forEach((v) => add(v, p.sku ?? ''))
    else if (!(p.parentId === null && p.variants)) rows.push({ family, p })
  }
  const d = data as { products?: { items?: GqlProduct[] }; product?: GqlProduct | null } | null
  d?.products?.items?.forEach((p) => add(p))
  if (d?.product) add(d.product)
  return rows
}

function renderGqlTable(data: unknown) {
  const box = $('#gql-table')
  box.replaceChildren()
  const rows = gqlRows(data)
  if (!rows.length) {
    box.append(el('p', 'gql__empty', 'No products matched this question.'))
    return
  }
  const families = new Set(rows.map((r) => r.family).filter(Boolean)).size
  box.append(el('p', 'gql__summary', `${rows.length} products${families ? ` from ${families} families` : ''}, in one request.`))
  const table = el('table')
  const head = el('tr')
  for (const h of ['SKU', 'State', 'Title', 'Price with IVA', 'Web store', 'Marketplace', 'What is missing']) head.append(el('th', '', h))
  const thead = el('thead')
  thead.append(head)
  const tbody = el('tbody')
  for (const { p } of rows) {
    const tr = el('tr')
    const score = (ch: string) => {
      const r = p.readiness?.find((x) => x.channel === ch)
      return r ? `${r.score}%` : '—'
    }
    const missing = (p.readiness ?? []).flatMap((r) => [...(r.missing ?? []), ...(r.problems ?? [])])
    tr.append(
      el('td', '', p.sku ?? '—'),
      el('td', '', STATE_NAMES[p.state ?? ''] ?? p.state ?? '—'),
      el('td', '', String(p.resolved?.display_title ?? '—')),
      el('td', '', colones(p.resolved?.price_with_tax)),
      el('td', '', score('webstore')),
      el('td', '', score('marketplace')),
      el('td', 'gql__missing', missing.length ? [...new Set(missing)].join(', ') : 'Nothing'),
    )
    tbody.append(tr)
  }
  table.append(thead, tbody)
  const wrap = el('div', 'gql__scroll')
  wrap.append(table)
  box.append(wrap)
}

function setupGraphql() {
  const ta = $('#gql-query') as HTMLTextAreaElement
  ta.value = PRESETS.coffee ?? ''
  const run = async () => {
    const r = await api<{ data?: unknown; errors?: { message: string }[] }>('/graphql', { method: 'POST', body: { query: ta.value }, key: 'demo-readonly' })
    $('#gql-out').textContent = JSON.stringify(r.body, null, 2)
    if (r.body.errors?.length) {
      $('#gql-table').replaceChildren(el('p', 'gql__error', `The query has a problem: ${r.body.errors.map((e) => e.message).join('; ')}`))
      return
    }
    renderGqlTable(r.body.data)
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-preset]')) {
    b.addEventListener('click', () => {
      ta.value = PRESETS[b.dataset.preset ?? ''] ?? ''
      void run()
    })
  }
  $('#gql-form').addEventListener('submit', (e) => {
    e.preventDefault()
    void run()
  })
}

// ---------------------------------------------------------------- boot

async function boot() {
  for (const b of document.querySelectorAll<HTMLButtonElement>('.role-switch button')) {
    b.addEventListener('click', () => {
      state.key = b.dataset.key ?? 'demo-editor'
      document.querySelectorAll('.role-switch button').forEach((x) => x.setAttribute('aria-checked', String(x === b)))
      toast(`Acting as ${b.textContent ?? ''}`)
    })
  }
  ;($('#locale') as HTMLSelectElement).addEventListener('change', (e) => {
    state.locale = (e.target as HTMLSelectElement).value
    void loadShelf(true)
  })
  $('#search').addEventListener('submit', (e) => {
    e.preventDefault()
    state.q = ($('#q') as HTMLInputElement).value.trim()
    void loadShelf(true)
  })
  $('#more').addEventListener('click', () => void loadShelf(false))
  $('#erp-import').addEventListener('click', () => void openErp())
  for (const id of ['#detail', '#erp']) {
    const d = $(id) as HTMLDialogElement
    d.addEventListener('click', (e) => {
      if (e.target === d) d.close()
    })
  }
  const { body } = await api<Meta>('/api/v1/meta', { key: 'demo-readonly' })
  state.meta = body
  renderAisles()
  setupGraphql()
  await Promise.all([loadShelf(true), refreshReceipt()])
  window.setInterval(() => void refreshReceipt(), 6_000)
}

void boot()
