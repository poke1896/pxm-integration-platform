// Safe formula language for computed properties.
//
// Examples:
//   CONCAT(brand, " ", name, " ", net_content, unit_of_measure)
//   ROUND(price * (1 + tax_rate / 100), 2)
//   IF(stock > 0, "available", "out_of_stock")
//
// Formulas are parsed into an AST and evaluated by a small interpreter. There is no
// `eval`, no property access on JS objects and no loops, so a formula written by a
// catalog manager cannot run arbitrary code. Inputs are limited in size and depth.

export type FormulaValue = string | number | boolean | null

type Node =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'null' }
  | { kind: 'ref'; name: string }
  | { kind: 'unary'; op: '-' | '!'; arg: Node }
  | { kind: 'binary'; op: string; left: Node; right: Node }
  | { kind: 'call'; fn: string; args: Node[] }

type Token =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'id'; v: string }
  | { t: 'op'; v: string }
  | { t: 'eof' }

export class FormulaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FormulaError'
  }
}

const MAX_SOURCE = 500
const MAX_DEPTH = 32
const MAX_STRING = 5_000

function tokenize(src: string): Token[] {
  if (src.length > MAX_SOURCE) throw new FormulaError(`formula longer than ${MAX_SOURCE} characters`)
  const out: Token[] = []
  let i = 0
  while (i < src.length) {
    const c = src.charAt(i)
    if (/\s/.test(c)) {
      i++
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src.charAt(i + 1)))) {
      let j = i
      while (j < src.length && /[0-9.]/.test(src.charAt(j))) j++
      const n = Number(src.slice(i, j))
      if (!Number.isFinite(n)) throw new FormulaError(`bad number "${src.slice(i, j)}"`)
      out.push({ t: 'num', v: n })
      i = j
    } else if (c === '"' || c === "'") {
      let j = i + 1
      let s = ''
      while (j < src.length && src.charAt(j) !== c) {
        if (src.charAt(j) === '\\' && j + 1 < src.length) j++
        s += src.charAt(j)
        j++
      }
      if (j >= src.length) throw new FormulaError('unterminated string')
      out.push({ t: 'str', v: s })
      i = j + 1
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i
      while (j < src.length && /[A-Za-z0-9_]/.test(src.charAt(j))) j++
      out.push({ t: 'id', v: src.slice(i, j) })
      i = j
    } else {
      const two = src.slice(i, i + 2)
      if (['<=', '>=', '!=', '==', '&&', '||'].includes(two)) {
        out.push({ t: 'op', v: two })
        i += 2
      } else if ('+-*/%(),<>=!&'.includes(c)) {
        out.push({ t: 'op', v: c })
        i++
      } else {
        throw new FormulaError(`unexpected character "${c}"`)
      }
    }
  }
  out.push({ t: 'eof' })
  return out
}

// Binding power for the Pratt parser (higher binds tighter).
const BP: Record<string, number> = {
  '||': 1, '&&': 2,
  '=': 3, '==': 3, '!=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4,
  '&': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7,
}

export function parseFormula(src: string): Node {
  const tokens = tokenize(src)
  let pos = 0
  const peek = () => tokens[pos] ?? { t: 'eof' as const }
  const next = () => tokens[pos++] ?? { t: 'eof' as const }
  const expectOp = (v: string) => {
    const tk = next()
    if (tk.t !== 'op' || tk.v !== v) throw new FormulaError(`expected "${v}"`)
  }

  const parseExpr = (minBp: number, depth: number): Node => {
    if (depth > MAX_DEPTH) throw new FormulaError('formula nested too deeply')
    let left = parsePrefix(depth)
    for (;;) {
      const tk = peek()
      if (tk.t !== 'op') break
      const bp = BP[tk.v]
      if (bp === undefined || bp <= minBp) break
      next()
      const right = parseExpr(bp, depth + 1)
      left = { kind: 'binary', op: tk.v === '==' ? '=' : tk.v, left, right }
    }
    return left
  }

  const parsePrefix = (depth: number): Node => {
    const tk = next()
    switch (tk.t) {
      case 'num':
        return { kind: 'num', value: tk.v }
      case 'str':
        return { kind: 'str', value: tk.v }
      case 'id': {
        const upper = tk.v.toUpperCase()
        if (upper === 'TRUE') return { kind: 'bool', value: true }
        if (upper === 'FALSE') return { kind: 'bool', value: false }
        if (upper === 'NULL') return { kind: 'null' }
        const after = peek()
        if (after.t === 'op' && after.v === '(') {
          next()
          const args: Node[] = []
          const close = peek()
          if (!(close.t === 'op' && close.v === ')')) {
            for (;;) {
              args.push(parseExpr(0, depth + 1))
              const sep = peek()
              if (sep.t === 'op' && sep.v === ',') {
                next()
                continue
              }
              break
            }
          }
          expectOp(')')
          return { kind: 'call', fn: upper, args }
        }
        return { kind: 'ref', name: tk.v }
      }
      case 'op':
        if (tk.v === '(') {
          const inner = parseExpr(0, depth + 1)
          expectOp(')')
          return inner
        }
        if (tk.v === '-' || tk.v === '!') return { kind: 'unary', op: tk.v, arg: parseExpr(8, depth + 1) }
        throw new FormulaError(`unexpected "${tk.v}"`)
      default:
        throw new FormulaError('unexpected end of formula')
    }
  }

  const ast = parseExpr(0, 0)
  if (peek().t !== 'eof') throw new FormulaError('unexpected trailing input')
  return ast
}

/** Property ids a formula reads; used to order computed properties and detect cycles. */
export function formulaDependencies(src: string): string[] {
  const deps = new Set<string>()
  const walk = (n: Node): void => {
    if (n.kind === 'ref') deps.add(n.name)
    else if (n.kind === 'unary') walk(n.arg)
    else if (n.kind === 'binary') {
      walk(n.left)
      walk(n.right)
    } else if (n.kind === 'call') n.args.forEach(walk)
  }
  walk(parseFormula(src))
  return [...deps]
}

const isBlank = (v: FormulaValue) => v === null || v === ''
const toNum = (v: FormulaValue): number => {
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v === null || v === '') return 0
  const n = Number(v)
  if (!Number.isFinite(n)) throw new FormulaError(`"${v}" is not a number`)
  return n
}
const toStr = (v: FormulaValue): string => (v === null ? '' : String(v))
const truthy = (v: FormulaValue): boolean => !(v === null || v === false || v === 0 || v === '')
const capped = (s: string) => {
  if (s.length > MAX_STRING) throw new FormulaError('result text too long')
  return s
}

type Fn = (args: FormulaValue[]) => FormulaValue
const arity = (name: string, args: FormulaValue[], min: number, max = min) => {
  if (args.length < min || args.length > max) throw new FormulaError(`${name} expects ${min === max ? min : `${min}-${max}`} arguments`)
}

const FUNCTIONS: Record<string, Fn> = {
  CONCAT: (a) => capped(a.map(toStr).join('')),
  JOIN: (a) => {
    arity('JOIN', a, 2, 50)
    const [sep, ...rest] = a
    return capped(rest.filter((v) => !isBlank(v)).map(toStr).join(toStr(sep ?? '')))
  },
  UPPER: (a) => (arity('UPPER', a, 1), toStr(a[0] ?? null).toUpperCase()),
  LOWER: (a) => (arity('LOWER', a, 1), toStr(a[0] ?? null).toLowerCase()),
  TRIM: (a) => (arity('TRIM', a, 1), toStr(a[0] ?? null).trim().replace(/\s+/g, ' ')),
  LEN: (a) => (arity('LEN', a, 1), toStr(a[0] ?? null).length),
  LEFT: (a) => (arity('LEFT', a, 2), toStr(a[0] ?? null).slice(0, Math.max(0, toNum(a[1] ?? 0)))),
  TRUNCATE: (a) => {
    arity('TRUNCATE', a, 2)
    const s = toStr(a[0] ?? null)
    const n = Math.max(1, toNum(a[1] ?? 0))
    return s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`
  },
  CONTAINS: (a) => (arity('CONTAINS', a, 2), toStr(a[0] ?? null).toLowerCase().includes(toStr(a[1] ?? null).toLowerCase())),
  ROUND: (a) => {
    arity('ROUND', a, 1, 2)
    const places = Math.min(10, Math.max(0, toNum(a[1] ?? 0)))
    const f = 10 ** places
    return Math.round(toNum(a[0] ?? null) * f) / f
  },
  ABS: (a) => (arity('ABS', a, 1), Math.abs(toNum(a[0] ?? null))),
  MIN: (a) => Math.min(...a.map(toNum)),
  MAX: (a) => Math.max(...a.map(toNum)),
  NUMBER: (a) => (arity('NUMBER', a, 1), toNum(a[0] ?? null)),
  TEXT: (a) => (arity('TEXT', a, 1), toStr(a[0] ?? null)),
  ISBLANK: (a) => (arity('ISBLANK', a, 1), isBlank(a[0] ?? null)),
  COALESCE: (a) => a.find((v) => !isBlank(v)) ?? null,
  NOT: (a) => (arity('NOT', a, 1), !truthy(a[0] ?? null)),
  AND: (a) => a.every(truthy),
  OR: (a) => a.some(truthy),
}

export type Resolver = (name: string) => FormulaValue

export function evaluate(node: Node, resolve: Resolver): FormulaValue {
  switch (node.kind) {
    case 'num':
    case 'str':
    case 'bool':
      return node.value
    case 'null':
      return null
    case 'ref':
      return resolve(node.name)
    case 'unary': {
      const v = evaluate(node.arg, resolve)
      return node.op === '-' ? -toNum(v) : !truthy(v)
    }
    case 'binary': {
      if (node.op === '&&') return truthy(evaluate(node.left, resolve)) && truthy(evaluate(node.right, resolve))
      if (node.op === '||') return truthy(evaluate(node.left, resolve)) || truthy(evaluate(node.right, resolve))
      const l = evaluate(node.left, resolve)
      const r = evaluate(node.right, resolve)
      switch (node.op) {
        case '+':
          return toNum(l) + toNum(r)
        case '-':
          return toNum(l) - toNum(r)
        case '*':
          return toNum(l) * toNum(r)
        case '/':
          if (toNum(r) === 0) throw new FormulaError('division by zero')
          return toNum(l) / toNum(r)
        case '%':
          if (toNum(r) === 0) throw new FormulaError('division by zero')
          return toNum(l) % toNum(r)
        case '&':
          return capped(toStr(l) + toStr(r))
        case '=':
          return l === r || toStr(l) === toStr(r)
        case '!=':
          return !(l === r || toStr(l) === toStr(r))
        case '<':
          return toNum(l) < toNum(r)
        case '<=':
          return toNum(l) <= toNum(r)
        case '>':
          return toNum(l) > toNum(r)
        case '>=':
          return toNum(l) >= toNum(r)
        /* c8 ignore next 2 */
        default:
          throw new FormulaError(`unknown operator ${node.op}`)
      }
    }
    case 'call': {
      if (node.fn === 'IF') {
        if (node.args.length < 2 || node.args.length > 3) throw new FormulaError('IF expects 2-3 arguments')
        const [cond, yes, no] = node.args as [Node, Node, Node | undefined]
        return truthy(evaluate(cond, resolve)) ? evaluate(yes, resolve) : no ? evaluate(no, resolve) : null
      }
      const fn = Object.hasOwn(FUNCTIONS, node.fn) ? FUNCTIONS[node.fn] : undefined
      if (!fn) throw new FormulaError(`unknown function ${node.fn}`)
      return fn(node.args.map((a) => evaluate(a, resolve)))
    }
  }
}

export function runFormula(src: string, resolve: Resolver): FormulaValue {
  const out = evaluate(parseFormula(src), resolve)
  if (typeof out === 'number' && !Number.isFinite(out)) throw new FormulaError('result is not a finite number')
  return out
}

export const FORMULA_FUNCTIONS = ['IF', ...Object.keys(FUNCTIONS)].sort()
