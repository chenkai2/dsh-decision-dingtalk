/**
 * Turn an assistant reply into something readable in a DingTalk chat.
 *
 * A reply may carry `dsh-ui` fences — structured JSON that the GUI renders as
 * cards. DingTalk has no such renderer, so a raw fence arrives as noise. Each
 * node is translated to plain lines here instead; anything unreadable is dropped
 * with a short note rather than pasted verbatim.
 */

/** Fence languages the client renders as cards. */
const CARD_FENCES = new Set(['dsh-ui', 'genui'])

/** Keep one card from flooding the chat on its own. */
const MAX_SPEC_NODES = 12

/** How deep nested card content is followed. */
const MAX_DEPTH = 3

/**
 * Render one reply for DingTalk markdown.
 * @param {string} text The assistant reply.
 * @returns {string} Markdown without card fences or doubled blank lines.
 */
export function toDingTalk(text) {
  if (typeof text !== 'string' || text.trim() === '') return ''
  const lines = text.split('\n')
  const out = []
  for (let index = 0; index < lines.length; index += 1) {
    const fence = /^\s*```\s*([0-9A-Za-z_-]*)\s*$/u.exec(lines[index])
    if (fence === null) {
      out.push(lines[index])
      continue
    }
    const language = fence[1].toLowerCase()
    const collected = collectBody(lines, index + 1, CARD_FENCES.has(language))
    index = collected.lastIndex
    const body = collected.body
    const closed = collected.closed
    if (!closed) {
      // A fence cut off mid-way (a truncated tail, usually) still holds content:
      // read it as a card when it looks like one, and never paste raw JSON.
      out.push(...(CARD_FENCES.has(language) || looksLikeCard(body.join('\n'))
        ? renderCard(body.join('\n'))
        : body))
      break
    }
    if (!CARD_FENCES.has(language)) {
      out.push(...renderCode(body))
      continue
    }
    out.push(...renderCard(body.join('\n')))
  }
  return tidy(stripDanglingCards(out.join('\n')))
}

/**
 * Read leftover card JSON that lost its fence.
 *
 * A tail truncated from the front leaves `nt":…}` style fragments; they are
 * card content, not prose, so parse them and render the parts that survive.
 * @param {string} text Markdown without fences.
 * @returns {string} Markdown with those fragments rendered.
 */
function stripDanglingCards(text) {
  if (!/"(items|columns|type)"\s*:/u.test(text)) return text
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return text
  const before = dropJsonFragment(text.slice(0, start))
  const body = text.slice(start, end + 1)
  const after = text.slice(end + 1).replace(/^\s*[\]},;]+/u, '')
  const rendered = looksLikeCard(body) ? renderCard(body).join('\n') : ''
  if (rendered === '') return text
  return `${before.trimEnd()}\n\n${rendered}\n\n${after.trimStart()}`
}

/**
 * Remove the last line when it is a fragment of the JSON that got cut.
 * @param {string} text Text before the fragment.
 * @returns {string} Text without the dangling piece.
 */
function dropJsonFragment(text) {
  const lines = text.split('\n')
  while (lines.length > 0) {
    const last = lines.at(-1).trim()
    // `nt":"…` / `"key":` / `…","` — JSON debris, not a sentence.
    if (/^[0-9A-Za-z_]{0,24}"\s*:/u.test(last) || /"[,\]]$/u.test(last)) lines.pop()
    else break
  }
  return lines.join('\n')
}

/**
 * Whether a fragment reads as a card spec.
 * @param {string} source Candidate text.
 * @returns {boolean} True when it carries card keys.
 */
function looksLikeCard(source) {
  return /"(items|columns|rows|pairs|type)"\s*:/u.test(source)
}

/**
 * Collect a fence body, honouring brackets for card fences.
 *
 * A card's JSON may contain a ``` code sample inside a string value; a plain
 * fence scan would stop there and cut the JSON in half. For card fences the
 * body ends at the first closing fence that appears with balanced brackets.
 * @param {string[]} lines All lines.
 * @param {number} start Index of the first body line.
 * @param {boolean} bracketAware Whether to wait for balanced brackets.
 * @returns {{ body: string[], closed: boolean, lastIndex: number }} Body and resume index.
 */
function collectBody(lines, start, bracketAware) {
  const body = []
  let depth = 0
  let inString = false
  let escaped = false
  /** The first closing fence: the answer when the brackets never balance. */
  let firstFence = -1
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]
    const isFence = /^\s*```\s*$/u.test(line)
    if (isFence && firstFence < 0) firstFence = index
    if (isFence && (!bracketAware || depth <= 0)) {
      return { body, closed: true, lastIndex: index }
    }
    body.push(line)
    if (!bracketAware) continue
    for (const char of line) {
      if (escaped) {
        escaped = false
        continue
      }
      if (inString) {
        if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') inString = true
      else if (char === '{' || char === '[') depth += 1
      else if (char === '}' || char === ']') depth -= 1
    }
  }
  if (firstFence >= 0) {
    // The card's own JSON is broken: end the body where a fence says it ends.
    return { body: lines.slice(start, firstFence), closed: true, lastIndex: firstFence }
  }
  return { body, closed: false, lastIndex: lines.length }
}

/**
 * Render a card fence: parse the JSON spec and translate its nodes.
 * @param {string} source The fence body.
 * @returns {string[]} Lines.
 */
function renderCard(source) {
  const spec = parseSpec(source)
  if (spec === undefined) return salvageCard(source)
  const items = Array.isArray(spec?.items) ? spec.items : Array.isArray(spec) ? spec : []
  const lines = []
  if (typeof spec?.title === 'string' && spec.title !== '') lines.push(`**${spec.title}**`)
  let used = 0
  for (const node of items) {
    if (used >= MAX_SPEC_NODES) {
      lines.push(`…（另有 ${items.length - used} 块未显示）`)
      break
    }
    const rendered = renderNode(node, 1)
    if (rendered.length > 0) {
      used += 1
      lines.push(...rendered)
    }
  }
  return lines.length === 0 ? ['（一张结构化卡片，内容无法转成文字）'] : lines
}

/**
 * Translate one card node.
 * @param {any} node One `items` entry.
 * @param {number} depth Nesting level.
 * @returns {string[]} Lines, empty when the node carries nothing readable.
 */
function renderNode(node, depth) {
  if (node === null || typeof node !== 'object') return []
  if (depth > MAX_DEPTH) return []
  switch (node.type) {
    case 'callout': {
      const title = node.title ?? node.label
      const body = stringify(node.content ?? node.text)
      return title === undefined ? asLines(body) : [`**${title}**`, ...asLines(body)]
    }
    case 'keyvalue': {
      const pairs = Array.isArray(node.pairs) ? node.pairs : []
      return pairs.map(pair => `· ${stringify(pair?.key)}：${oneLine(pair?.value)}`)
    }
    case 'table':
      return renderTable(node.columns, node.rows)
    case 'code': {
      const body = stringify(node.code ?? node.content)
      return body === '' ? [] : ['```', ...body.split('\n').slice(0, 30), '```']
    }
    case 'steps': {
      const steps = Array.isArray(node.steps) ? node.steps : []
      return steps.map((step, index) => `${index + 1}. ${oneLine(step?.title ?? step?.label ?? step)}`)
    }
    case 'choices': {
      const choices = Array.isArray(node.choices) ? node.choices : []
      const labels = choices.map(choice => oneLine(choice?.label ?? choice)).filter(label => label !== '')
      return labels.length === 0 ? [] : [`可选：${labels.join(' / ')}`]
    }
    case 'chart':
    case 'echart':
    case 'mermaid':
    case 'diagram':
    case 'gantt':
    case 'schedule':
    case 'compare':
      return [`（${chartLabel(node)}，形状在工作台里看）`]
    case 'card': {
      const lines = []
      if (typeof node.title === 'string' && node.title !== '') lines.push(`**${node.title}**`)
      for (const child of asArray(node.children ?? node.items)) {
        lines.push(...renderNode(child, depth + 1))
      }
      return lines
    }
    default:
      // Texts and unknown blocks still carry readable content sometimes.
      return asLines(stringify(node.content ?? node.text ?? node.label ?? '')).slice(0, 6)
  }
}

/**
 * Name a visual block by whatever it calls itself.
 * @param {any} node The visual node.
 * @returns {string} A short label.
 */
function chartLabel(node) {
  const kind = node.type === 'mermaid' || node.type === 'diagram' || node.type === 'gantt' ? '图' : '图表'
  const name = oneLine(node.title ?? node.caption ?? '')
  return name === '' ? kind : `${kind}：${name}`
}

/**
 * Keep a fenced block readable but bounded.
 * @param {string[]} body Fence body lines.
 * @returns {string[]} Lines including the fence markers.
 */
function renderCode(body) {
  const kept = body.slice(0, 20)
  if (body.length > kept.length) kept.push(`…（省 ${body.length - kept.length} 行）`)
  return ['```', ...kept, '```']
}

/**
 * Split text into non-empty lines.
 * @param {string} text Source text.
 * @returns {string[]} Lines.
 */
function asLines(text) {
  return text === '' ? [] : text.split('\n').filter(line => line.trim() !== '')
}

/**
 * Collapse a value that may be text, a number, or a small object.
 * @param {unknown} value Any card field.
 * @returns {string} One line of plain text.
 */
function oneLine(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.replace(/\s+/gu, ' ').trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(item => oneLine(item)).filter(item => item !== '').join('、')
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * Read a field that may be absent.
 * @param {unknown} value Any card field.
 * @returns {string} Plain text, or an empty string.
 */
function stringify(value) {
  return oneLine(value)
}

/**
 * Coerce a value to an array.
 * @param {unknown} value Any card field.
 * @returns {any[]} The value as an array, empty when it is not one.
 */
function asArray(value) {
  return Array.isArray(value) ? value : []
}

/**
 * Put a blank line around every Markdown table.
 *
 * DingTalk renders a table only when the block stands on its own; a heading or
 * paragraph directly above it makes the whole thing one paragraph, and then the
 * rows arrive as pipe-separated text.
 * @param {string} text Markdown.
 * @returns {string} Markdown with isolated table blocks.
 */
function spaceTables(text) {
  const lines = text.split('\n')
  const out = []
  let fence = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\s*```/u.test(line)) fence = !fence
    const row = !fence && line.startsWith('|')
    const previous = out.at(-1)
    if (row && previous !== undefined && previous.trim() !== '' && !previous.startsWith('|')) {
      out.push('')
    }
    if (!row && previous !== undefined && previous.startsWith('|') && line.trim() !== '') {
      out.push('')
    }
    out.push(line)
  }
  return out.join('\n')
}

/**
 * Drop doubled blank lines and trailing spaces; comments in chat render with them.
 * @param {string} text Markdown.
 * @returns {string} Tidied markdown.
 */
function tidy(text) {
  return spaceTables(text)
    .replace(/[ \t]+$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}
/**
 * Render a table node as a Markdown table, which DingTalk does display.
 * @param {unknown} columns Header cells.
 * @param {unknown} rows Row arrays.
 * @returns {string[]} Markdown table lines.
 */
function renderTable(columns, rows) {
  const head = asArray(columns).map(cell => cellText(cell))
  const body = asArray(rows).map(row => asArray(row).map(cell => cellText(cell)))
  const width = Math.max(head.length, ...body.map(row => row.length), 1)
  if (head.length === 0 && body.length === 0) return []
  const pad = (cells) => Array.from({ length: width }, (_, index) => cells[index] ?? '')
  const lines = []
  if (head.length > 0) {
    lines.push(`| ${pad(head).join(' | ')} |`)
    lines.push(`| ${pad(head).map(() => '---').join(' | ')} |`)
  }
  for (const row of body.slice(0, 12)) lines.push(`| ${pad(row).join(' | ')} |`)
  if (body.length > 12) lines.push(`…（另有 ${body.length - 12} 行）`)
  return lines
}

/**
 * One table cell, safe inside a Markdown table.
 * @param {unknown} value Cell value.
 * @returns {string} Cell text with pipes escaped and newlines flattened.
 */
function cellText(value) {
  return oneLine(value).replace(/\|/gu, '\\|')
}

/**
 * Parse a card body, repairing the malformed shapes a model produces most often.
 * @param {string} source The fence body.
 * @returns {any} The parsed spec, or undefined when it cannot be read.
 */
function parseSpec(source) {
  const closed = closeBrackets(source)
  const attempts = [source, repair(source), closed, repair(closed ?? source)]
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt)
    } catch {
      // Try the next repair level.
    }
  }
  return undefined
}

/**
 * Append the brackets a truncated card forgot.
 *
 * Models regularly stop the JSON one or two closers early — `{"items":[…}]}`
 * instead of `…}]}]}` — and a strict parse then reports the *last* element as
 * the problem. Walking the brackets recovers the intent without guessing keys.
 * @param {string} source Raw card body.
 * @returns {string|undefined} Balanced text, or undefined when the brackets cross.
 */
function closeBrackets(source) {
  const stack = []
  let inString = false
  let escaped = false
  for (const char of source) {
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') stack.push('}')
    else if (char === '[') stack.push(']')
    else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return undefined
    }
  }
  if (stack.length === 0) return source
  return source + stack.reverse().join('')
}

/**
 * Repair the JSON a model actually writes.
 *
 * The common breakage is `{"columns":[…],["rows":[…]]}` — the opening `[` of a
 * key/value pair lands where the key belongs. Trailing commas and bare keys
 * travel with it.
 * @param {string} source Raw card body.
 * @returns {string} A candidate JSON text.
 */
function repair(source) {
  return source
    // `,["rows":` → `,"rows":` — a stray array opener before a *key*. The quoted
    // token must be an identifier followed by a colon, so row arrays are left alone.
    .replace(/,\s*\[\s*"([A-Za-z_][0-9A-Za-z_]*)"\s*:/gu, ',"$1":')
    // Trailing comma before a closer.
    .replace(/,(\s*[\]}])/gu, '$1')
    // Bare key: `{rows:` / `,"rows":`
    .replace(/([{,]\s*)([A-Za-z_][0-9A-Za-z_]*)\s*:/gu, '$1"$2":')
}

/**
 * Recover what a broken card still says, instead of dropping it.
 *
 * Columns and rows are read by pattern, so a table the parser rejected still
 * arrives as a table; otherwise the readable strings are listed as bullets.
 * @param {string} source Raw card body.
 * @returns {string[]} Lines.
 */
function salvageCard(source) {
  const note = '（这张卡片 JSON 不完整，下面按能读到的内容还原）'
  const columnMatches = [...source.matchAll(/"columns"\s*:\s*\[([^\]]*)\]/gu)]
  const columns = columnMatches.at(-1)?.[1]
  // Rows are an array of arrays: `"rows":[[…],[…]]`. Take the last such block,
  // which is the one a truncation leaves intact.
  const rowMatches = [...source.matchAll(/"rows"\s*:\s*\[\s*(\[[\s\S]*\])\s*\]/gu)]
  const rowsRaw = rowMatches.at(-1)?.[1]
  const lines = [note]
  if (columns !== undefined) {
    const head = [...columns.matchAll(/"((?:[^"\\]|\\.)*)"/gu)]
      .map(match => match[1])
      .filter(cell => !cell.includes('…'))
    // A greedy capture can re-read the header row; drop rows that repeat it.
    const rows = (rowsRaw === undefined ? [] : splitRows(rowsRaw))
      .filter(row => row.join('|') !== head.join('|'))
    const table = renderTable(head, rows)
    if (table.length > 0) {
      lines.push(...table)
    }
  } else {
    const pairs = [...source.matchAll(/"([^"]{1,30})"\s*:\s*"([^"]{1,400})"/gu)]
      .filter(match => !['type', 'title', 'tone', 'gap'].includes(match[1]))
      .slice(0, 12)
    for (const [, key, value] of pairs) lines.push(`· ${key}：${value.replace(/\\n/gu, ' ')}`)
  }
  const code = /"code"\s*:\s*"((?:[^"\\]|\\.)*)"/u.exec(source)?.[1]
  if (code !== undefined && code !== '') {
    lines.push('```', ...code.replace(/\\n/gu, '\n').split('\n').slice(0, 20), '```')
  }
  if (lines.length === 1) {
    // Nothing structured survived: keep the readable text, bounded.
    const text = source.replace(/[{}[\]"]/gu, ' ').replace(/\s+/gu, ' ').trim()
    lines.push(text.slice(0, 300))
  }
  return lines
}

/**
 * Split a raw `rows` body into rows of cells.
 * @param {string} body Text after `"rows":`.
 * @returns {string[][]} Rows of cell strings.
 */
function splitRows(body) {
  const rows = []
  for (const rowMatch of body.matchAll(/\[([^[\]]*)\]/gu)) {
    rows.push([...rowMatch[1].matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map(match => match[1]))
  }
  return rows.filter(row => row.length > 0)
}
