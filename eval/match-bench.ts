/**
 * Accuracy benchmark for the StripSafe batch matcher.
 *
 * There is no public labelled set for "user scanned a strip and got this OCR
 * reading", so we synthesise one from the real CDSCO snapshot:
 *
 *   POSITIVES  a real alert row -> a query a phone would plausibly produce
 *              (batch read with realistic OCR confusions, names partially read)
 *              Ground truth: this batch IS in an alert list.
 *
 *   NEGATIVES  a batch number verified absent from the index, paired with a real
 *              product/manufacturer from an unrelated row.
 *              Ground truth: this batch is NOT in any list.
 *
 * The metric that matters is RECALL: a miss means someone holding a bad strip is
 * told nothing. Precision bounds how much noise we create doing it.
 *
 * Baseline is exact-match lookup, which is what the CDSCO portal and every
 * competitor site does today. That is the number we have to beat.
 */

import { readFileSync } from 'node:fs'
import { buildIndex, canonicalBatch, matchBatch, type AlertIndex, type Query } from '../src/lib/match.ts'
import type { AlertRow } from '../src/lib/types.ts'

const snapshot = JSON.parse(readFileSync(new URL('../data/alerts.json', import.meta.url), 'utf8'))
const rows: AlertRow[] = snapshot.rows ?? snapshot
const index: AlertIndex = buildIndex(rows)

// ---------------------------------------------------------------- determinism

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = mulberry32(20261209)
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!

// ------------------------------------------------------------------- OCR noise

const TWINS: ReadonlyArray<readonly [string, string]> = [
  ['0', 'O'], ['1', 'I'], ['1', 'l'], ['5', 'S'], ['8', 'B'], ['2', 'Z'], ['0', 'Q'], ['6', 'G'],
]

/** Swap `n` characters for their OCR confusion twin. Deterministic. */
function corrupt(batch: string, n: number): string {
  if (n === 0 || batch.length === 0) return batch
  const chars = batch.split('')
  const positions = new Set<number>()
  let guard = 0
  while (positions.size < Math.min(n, chars.length) && guard < 200) {
    positions.add(Math.floor(rand() * chars.length))
    guard += 1
  }
  for (const i of positions) {
    const c = chars[i]!
    const pair = TWINS.find(([a, b]) => a === c.toUpperCase() || b === c.toUpperCase())
    if (!pair) continue
    const [a, b] = pair
    chars[i] = c.toUpperCase() === a ? (b === 'l' ? 'I' : b) : a
  }
  return chars.join('')
}

/** Users read the first line of a manufacturer block, not the whole address. */
function firstLine(value: string, maxTokens = 4): string {
  const cleaned = String(value || '').replace(/\s+/g, ' ').trim()
  return cleaned.split(' ').slice(0, maxTokens).join(' ')
}

const namePool = rows.filter((r) => r.productName && r.manufacturedBy && r.batchNo)

function positiveQuery(row: AlertRow, errors: number): Query {
  const brand = rand() < 0.5 ? row.brandName : row.productName
  return {
    batch: corrupt(String(row.batchNo), errors),
    product: String(brand || '').slice(0, 40),
    manufacturer: firstLine(row.manufacturedBy),
  }
}

// --------------------------------------------------------------- negative set

const ALPHABET = '0123456789ABCDEFGHJKLMNPQRTUVWXY'

/** A batch string of the same length distribution that provably is not indexed. */
function absentBatch(length: number): string {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    let out = ''
    for (let i = 0; i < length; i += 1) out += ALPHABET[Math.floor(rand() * ALPHABET.length)]
    const key = canonicalBatch(out)
    if (key.length < 3) continue
    // must be at canonical distance >= 2 from every indexed key
    let clashes = false
    for (const indexed of index.byKey.keys()) {
      if (Math.abs(indexed.length - key.length) > 2) continue
      if (distanceAtMost1(indexed, key)) { clashes = true; break }
    }
    if (!clashes) return out
  }
  return 'ZZZZZZZZZZZZZZZZ'
}

function distanceAtMost1(a: string, b: string): boolean {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0, j = 0, edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue }
    edits += 1
    if (edits > 1) return false
    if (a.length > b.length) i += 1
    else if (b.length > a.length) j += 1
    else { i += 1; j += 1 }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}

function negativeQuery(): Query {
  const ref = pick(namePool)
  const srcLen = String(ref.batchNo).length
  const length = Math.min(Math.max(srcLen, 4), 14)
  return {
    batch: absentBatch(length),
    product: String(ref.productName || '').slice(0, 40),
    manufacturer: firstLine(ref.manufacturedBy),
  }
}

// -------------------------------------------------------------------- baselines

/** What the CDSCO portal does: exact text lookup on the batch number. */
function exactMatch(query: Query): boolean {
  const key = String(query.batch).toUpperCase().replace(/[^A-Z0-9/-]/g, '')
  return RAW_KEYS.has(key)
}

// A literal key set: the raw normalised batch strings, with NO confusion
// folding. This is the honest baseline — it is what a portal's SQL equality
// does. (The canonical `index` folds 0/O, 1/I/L, S/5, B/8, Z/2, so using it
// here would make the baseline fail for the wrong reason.)
const RAW_KEYS = new Set<string>()
for (const row of rows) {
  const key = String(row.batchNo || '').toUpperCase().replace(/[^A-Z0-9/-]/g, '')
  if (key.length >= 3) RAW_KEYS.add(key)
}

function stripSafe(query: Query): { hit: boolean; status: string } {
  const outcome = matchBatch(query, index)
  return { hit: outcome.status !== 'clear', status: outcome.status }
}

// ------------------------------------------------------------------------ run

type Row = { condition: string; positives: number; recallExact: number; recallUs: number; flaggedUs: number; negatives: number; fprExact: number; fprUs: number }
const N_POS = 800
const N_NEG = 800
const CONDITIONS: Array<{ name: string; errors: number }> = [
  { name: 'clean batch (no OCR error)', errors: 0 },
  { name: '1 OCR character wrong', errors: 1 },
  { name: '2 OCR characters wrong', errors: 2 },
  { name: '3 OCR characters wrong', errors: 3 },
]

const results: Row[] = []

for (const cond of CONDITIONS) {
  // Positives must be rows with a batch long enough to be corruptible.
  const pool = namePool.filter((r) => {
    const n = String(r.batchNo)
    return n.length >= 5 && n.length <= 20
  })
  let posHitExact = 0, posHitUs = 0, posFlagged = 0
  for (let i = 0; i < N_POS; i += 1) {
    const row = pool[Math.floor(rand() * pool.length)]!
    const q = positiveQuery(row, cond.errors)
    if (exactMatch(q)) posHitExact += 1
    const r = stripSafe(q)
    if (r.hit) posHitUs += 1
    if (r.status === 'flagged') posFlagged += 1
  }

  let negHitExact = 0, negHitUs = 0
  for (let i = 0; i < N_NEG; i += 1) {
    const q = negativeQuery()
    if (exactMatch(q)) negHitExact += 1
    if (stripSafe(q).hit) negHitUs += 1
  }

  results.push({
    condition: cond.name,
    positives: N_POS,
    recallExact: posHitExact / N_POS,
    recallUs: posHitUs / N_POS,
    flaggedUs: posFlagged / N_POS,
    negatives: N_NEG,
    fprExact: negHitExact / N_NEG,
    fprUs: negHitUs / N_NEG,
  })
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`.padStart(7)

console.log(`\nStripSafe matcher benchmark — ${rows.length} real CDSCO rows, ${index.byKey.size} unique batch keys`)
console.log(`positives: ${N_POS} per condition (drawn from real alert rows)`)
console.log(`negatives: ${N_NEG} per condition (verified absent at canonical distance >= 2)\n`)
console.log('condition                     | recall(exact) | recall(StripSafe) | flagged | FPR(exact) | FPR(StripSafe)')
console.log('------------------------------|---------------|-------------------|---------|------------|---------------')
for (const r of results) {
  console.log(
    `${r.condition.padEnd(29)} |${pct(r.recallExact)}      |${pct(r.recallUs)}           |${pct(r.flaggedUs)} |${pct(r.fprExact)}    |${pct(r.fprUs)}`,
  )
}

const clean = results[0]!
const noisy = results[1]!
console.log(`\nHEADLINE at 1 OCR error per scan:`)
console.log(`  recall      exact ${pct(noisy.recallExact)}  ->  StripSafe ${pct(noisy.recallUs)}`)
console.log(`  false alarm exact ${pct(noisy.fprExact)}  ->  StripSafe ${pct(noisy.fprUs)}`)
console.log(`\nAt zero OCR error: recall ${pct(clean.recallUs)}, false alarm ${pct(clean.fprUs)}`)

const out = {
  generatedAt: new Date().toISOString(),
  rowCount: rows.length,
  uniqueBatchKeys: index.byKey.size,
  nPerCondition: N_POS,
  results,
}
const { writeFileSync } = await import('node:fs')
writeFileSync(new URL('../data/benchmark.json', import.meta.url), JSON.stringify(out, null, 1))
console.log('\nwrote data/benchmark.json')
