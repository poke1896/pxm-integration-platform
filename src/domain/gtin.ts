// GS1 GTIN validation (GTIN-8, GTIN-12/UPC-A, GTIN-13/EAN-13, GTIN-14).
// The last digit is a mod-10 check digit: from the right (excluding the check digit),
// digits are weighted 3,1,3,1... ; the check digit brings the sum to a multiple of 10.

const VALID_LENGTHS = new Set([8, 12, 13, 14])

export function gtinCheckDigit(body: string): number {
  if (!/^\d+$/.test(body)) throw new Error('GTIN body must be numeric')
  let sum = 0
  for (let i = 0; i < body.length; i++) {
    const digit = body.charCodeAt(body.length - 1 - i) - 48
    sum += digit * (i % 2 === 0 ? 3 : 1)
  }
  return (10 - (sum % 10)) % 10
}

export function isValidGtin(value: string): boolean {
  if (!/^\d+$/.test(value) || !VALID_LENGTHS.has(value.length)) return false
  return gtinCheckDigit(value.slice(0, -1)) === Number(value.at(-1))
}

/** Pads any valid GTIN to the 14-digit form used as a canonical key. */
export function toGtin14(value: string): string {
  if (!isValidGtin(value)) throw new Error(`invalid GTIN: ${value}`)
  return value.padStart(14, '0')
}

/** Builds a valid GTIN-13 from a 12-digit body (used by the seed generator). */
export function makeGtin13(body12: string): string {
  return body12 + String(gtinCheckDigit(body12))
}
