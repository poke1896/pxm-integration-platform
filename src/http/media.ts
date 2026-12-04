// Placeholder product images (SVG) so the demo catalog has media without a CDN.
// Ids look like "dairy-0001-a"; the category picks the palette.

const PALETTE: Record<string, [string, string]> = {
  dairy: ['#e8f1f8', '#2f5d8a'],
  bakery: ['#f7ecdc', '#8a5a2b'],
  beverages: ['#fbe9e3', '#a2462c'],
  produce: ['#eaf4e4', '#3f7a2f'],
  pantry: ['#f5f0e1', '#7a6a2f'],
  snacks: ['#fff1d6', '#b86e00'],
  frozen: ['#e6f6f7', '#1f7a80'],
  household: ['#efeaf7', '#5a4a8a'],
  personal_care: ['#f7e8f0', '#8a2f5d'],
}

export function productSvg(id: string): string | undefined {
  const m = /^([a-z_]+)-(\d{4})-([ab])$/.exec(id)
  if (!m) return undefined
  const [, category = '', num = '', view = 'a'] = m
  const [bg, ink] = PALETTE[category] ?? ['#eeeeee', '#333333']
  const label = category.replace('_', ' ').toUpperCase()
  const pack =
    view === 'a'
      ? `<rect x="150" y="90" width="300" height="420" rx="28" fill="#fff" stroke="${ink}" stroke-width="6"/><rect x="150" y="200" width="300" height="150" fill="${ink}"/>`
      : `<path d="M200 120h200l40 380H160z" fill="#fff" stroke="${ink}" stroke-width="6"/><rect x="185" y="240" width="230" height="110" fill="${ink}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" role="img" aria-label="${label} ${num}"><rect width="600" height="600" fill="${bg}"/>${pack}<text x="300" y="290" text-anchor="middle" font-family="monospace" font-size="34" font-weight="700" fill="#fff">${label}</text><text x="300" y="330" text-anchor="middle" font-family="monospace" font-size="22" fill="#fff">No. ${num}</text></svg>`
}
