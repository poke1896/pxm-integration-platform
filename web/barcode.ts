// Real EAN-13 barcode drawn as SVG from the product GTIN (GS1 encoding: the first
// digit picks the L/G parity pattern of the left half; the right half uses R codes).

const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011']
const G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111']
const R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100']
const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL']

export function ean13Bits(gtin: string): string | null {
  if (!/^\d{13}$/.test(gtin)) return null
  const d = [...gtin].map(Number)
  const parity = PARITY[d[0] ?? 0] ?? 'LLLLLL'
  let bits = '101'
  for (let i = 1; i <= 6; i++) bits += (parity[i - 1] === 'L' ? L : G)[d[i] ?? 0]
  bits += '01010'
  for (let i = 7; i <= 12; i++) bits += R[d[i] ?? 0]
  return bits + '101'
}

const NS = 'http://www.w3.org/2000/svg'

export function barcodeSvg(gtin: string): SVGSVGElement | null {
  const bits = ean13Bits(gtin)
  if (!bits) return null
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', `0 0 ${bits.length + 18} 62`)
  svg.setAttribute('class', 'barcode')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', `EAN-13 ${gtin}`)
  const guards = new Set([0, 1, 2, 45, 46, 47, 48, 49, 92, 93, 94])
  let x = 0
  while (x < bits.length) {
    if (bits[x] === '1') {
      let w = 1
      while (bits[x + w] === '1') w++
      const r = document.createElementNS(NS, 'rect')
      r.setAttribute('x', String(x + 9))
      r.setAttribute('y', '0')
      r.setAttribute('width', String(w))
      r.setAttribute('height', guards.has(x) ? '54' : '48')
      svg.append(r)
      x += w
    } else x++
  }
  const digits = (txt: string, at: number) => {
    const t = document.createElementNS(NS, 'text')
    t.setAttribute('x', String(at))
    t.setAttribute('y', '60')
    t.textContent = txt
    svg.append(t)
  }
  digits(gtin.slice(0, 1), 1)
  digits(gtin.slice(1, 7), 14)
  digits(gtin.slice(7), 60)
  return svg
}
