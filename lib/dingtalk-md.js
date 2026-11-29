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
  let spec
  try {
    spec = JSON.parse(source)
  } catch {
    return ['（这里原本是一张结构化卡片，钉钉里显示不了，已省略）']
  }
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
    case 'table': {
      const columns = Array.isArray(node.columns) ? node.columns : []
      const rows = Array.isArray(node.rows) ? node.rows : []
      const lines = []
      if (columns.length > 0) lines.push(`（表：${columns.join(' | ')}）`)
      for (const row of rows.slice(0, 8)) {
        const cells = Array.isArray(row) ? row.map(cell => oneLine(cell)) : [oneLine(row)]
        lines.push(`· ${cells.join(' ｜ ')}`)
      }
      if (rows.length > 8) lines.push(`…（另有 ${rows.length - 8} 行）`)
      return lines
    }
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