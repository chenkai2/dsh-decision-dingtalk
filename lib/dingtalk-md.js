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
    const body = []
    let closed = false
    for (index += 1; index < lines.length; index += 1) {
      if (/^\s*```\s*$/u.test(lines[index])) {
        closed = true
        break
      }
      body.push(lines[index])
    }
    if (!closed) {
      // Unterminated fence: keep the text, minus the opening marker.
      out.push(...body)
      break
    }
    if (!CARD_FENCES.has(language)) {
      out.push(...renderCode(body))
      continue
    }
    out.push(...renderCard(body.join('\n')))
  }
  return tidy(out.join('\n'))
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
 * Drop doubled blank lines and trailing spaces; comments in chat render with them.
 * @param {string} text Markdown.
 * @returns {string} Tidied markdown.
 */
function tidy(text) {
  return text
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
  const attempts = [source, repair(source), repair(repair(source))]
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
  const columns = /"columns"\s*:\s*\[([^\]]*)\]/u.exec(source)?.[1]
  const rowsRaw = /"rows"\s*:\s*\[([\s\S]*)\]/u.exec(source)?.[1]
  const lines = [note]
  if (columns !== undefined) {
    const head = [...columns.matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map(match => match[1])
    const rows = rowsRaw === undefined ? [] : splitRows(rowsRaw)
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
