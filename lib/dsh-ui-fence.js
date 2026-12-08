/**
 * Read a `dsh-ui` fence the way the GenUI renderer does.
 *
 * Ported from `@changfenhuang/dsh-genui`'s `src/shared/fence-language.ts` and
 * `src/shared/fence-repair.ts`: the same fence can arrive with trailing
 * punctuation on its label, with the table's `rows` written as a sibling array
 * of `columns`, with keys that never got their value, or cut short before the
 * last closer. Repairing those shapes here keeps this plugin from inventing its
 * own dialect of the same fence.
 */

/** Fence labels a GenUI fence may carry, after punctuation and case folding. */
const LABEL = 'dsh-ui'

/** Punctuation a model leaves on the fence label (`dsh-ui>`, `dsh-ui\``, `dsh-ui。`). */
const TRAILING_PUNCTUATION = /[>`"'.,;:)\]】」』、。：；）】]+$/u

/**
 * Whether a fence label names a GenUI fence.
 * @param {string} language Fence label from the reply.
 * @returns {boolean} True for `dsh-ui` in any tolerated spelling.
 */
export function isGenuiFence(language) {
  if (typeof language !== 'string') return false
  const trimmed = language.trim().toLowerCase()
  if (trimmed === LABEL) return true
  return trimmed.replace(TRAILING_PUNCTUATION, '').trim() === LABEL
}

/**
 * Turn one fence body into a spec object, repairing the shapes that appear in practice.
 * @param {string} raw Fence body.
 * @returns {any} The parsed spec, or undefined when nothing readable survives.
 */
export function readFenceSpec(raw) {
  if (typeof raw !== 'string') return undefined
  const candidates = []
  for (const candidate of [raw, rewriteTables(raw), trimToRoot(raw), closeBrackets(trimToRoot(raw) ?? raw), completeBrackets(raw)]) {
    if (typeof candidate === 'string' && candidate !== '') candidates.push(candidate)
  }
  for (const candidate of candidates) {
    const direct = tryParse(candidate)
    if (direct !== undefined) return direct
    const repaired = tryParse(closeBrackets(candidate) ?? '')
    if (repaired !== undefined) return repaired
    const tuple = tryParse(dropValuelessKeys(candidate))
    if (tuple !== undefined) return tuple
  }
  return undefined
}

/**
 * Parse one candidate text.
 * @param {string} text JSON text.
 * @returns {any} Parsed value, or undefined.
 */
function tryParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Rewrite the two Tetris spellings of a table into `"rows": […]`.
 *
 * Ported from `rewriteTetrisTableColumns`: `columns` followed by a key inside the
 * array (`,["rows":[…]`) or by a bare matrix (`,[[…]`) both mean the rows are a
 * sibling of `columns`.
 * @param {string} raw Fence body.
 * @returns {string|undefined} Rewritten body, or undefined when nothing changed.
 */
export function rewriteTables(raw) {
  if (!/"columns"\s*:\s*\[/u.test(raw)) return undefined
  let text = ''
  let rest = raw
  let edits = 0
  while (true) {
    const match = /"columns"\s*:\s*\[/u.exec(rest)
    if (match === null) {
      text += rest
      break
    }
    const start = match.index + match[0].length
    const end = matchBracket(rest, start - 1)
    if (end < 0) return undefined
    const after = rest.slice(end + 1)
    const keyed = /^\s*,\s*\[\s*"rows"\s*:\s*\[/u.exec(after)
    if (keyed !== null) {
      const through = end + 1 + keyed[0].length
      text += `${rest.slice(0, end + 1)},"rows":[`
      rest = rest.slice(through)
      edits += 1
      continue
    }
    const bareMatrix = /^\s*,\s*\[/u.exec(after)
    if (bareMatrix === null) {
      text += rest.slice(0, end + 1)
      rest = after
      continue
    }
    const through = end + 1 + bareMatrix[0].length
    text += `${rest.slice(0, through).replace(/,\s*\[$/u, ', "rows": [')}`
    rest = rest.slice(through)
    edits += 1
  }
  if (edits === 0) return undefined
  return dropUnpairedClosers(text)
}

/**
 * Index of the bracket matching the one at `open`.
 * @param {string} text Source.
 * @param {number} open Index of `[`.
 * @returns {number} Index of the matching `]`, or -1.
 */
function matchBracket(text, open) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = open; index < text.length; index += 1) {
    const ch = text[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/**
 * Drop closers the rewrite left without a partner.
 * @param {string} text Source.
 * @returns {string} Text with balanced closers only.
 */
function dropUnpairedClosers(text) {
  const stack = []
  let out = ''
  let inString = false
  let escaped = false
  for (const ch of text) {
    if (escaped) {
      out += ch
      escaped = false
      continue
    }
    if (inString) {
      out += ch
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']')
      out += ch
      continue
    }
    if (ch === '}' || ch === ']') {
      if (stack.at(-1) === ch) {
        stack.pop()
        out += ch
      }
      continue
    }
    out += ch
  }
  return out
}

/**
 * Cut the text at the first balanced root, dropping trailing prose.
 *
 * Ported from `trimToBalancedRoot`: a fence that ends with a sentence after the
 * JSON still yields the JSON.
 * @param {string} raw Fence body.
 * @returns {string|undefined} The balanced prefix, or undefined.
 */
export function trimToRoot(raw) {
  const start = raw.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < raw.length; index += 1) {
    const ch = raw[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return raw.slice(start, index + 1)
    }
  }
  return undefined
}

/**
 * Append the closers a truncated fence forgot, or drop the ones it doubled.
 * @param {string} raw Source text.
 * @returns {string|undefined} Balanced text, or undefined when the brackets cross.
 */
export function closeBrackets(raw) {
  const stack = []
  let inString = false
  let escaped = false
  for (const ch of raw) {
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']')
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return undefined
    }
  }
  return stack.length === 0 ? raw : raw + stack.reverse().join('')
}

/**
 * Insert the closers a nested value forgot.
 *
 * A model that drops one `]` inside `"rows": [[…],["部门","…"]}` leaves a `}`
 * where the array should close; appending at the end cannot fix that, and the
 * whole fence would otherwise fall back to salvage. Inserting the missing
 * closer just before the mismatched one keeps the rest of the value readable.
 * @param {string} raw Source text.
 * @returns {string} Text with closers inserted; unchanged when already balanced.
 */
export function completeBrackets(raw) {
  let out = ''
  const stack = []
  let inString = false
  let escaped = false
  for (const ch of raw) {
    if (escaped) {
      out += ch
      escaped = false
      continue
    }
    if (inString) {
      out += ch
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']')
      out += ch
      continue
    }
    if (ch === '}' || ch === ']') {
      // Close the opened values this closer must finish, but never more than a
      // few levels: beyond that the text is broken in a way guessing cannot fix.
      let inserted = 0
      while (stack.length > 0 && stack.at(-1) !== ch && inserted < 3) {
        out += stack.pop()
        inserted += 1
      }
      if (stack.at(-1) === ch) {
        stack.pop()
        out += ch
      }
      continue
    }
    out += ch
  }
  if (inString) out += '"'
  while (stack.length > 0) out += stack.pop()
  return out
}

/**
 * Drop object keys that never got a value: `{"columns", "rows":[…]}`.
 *
 * Ported from `skipValuelessKeys`: only a complete quoted key directly followed by
 * a comma is dropped, so ordinary strings are never touched.
 * @param {string} raw Fence body.
 * @returns {string} Body without valueless keys.
 */
export function dropValuelessKeys(raw) {
  return raw.replace(/([{,]\s*)("(?:[^"\\]|\\.)*")\s*,(?=\s*"(?:[^"\\]|\\.)*"\s*:)/gu, '$1')
}