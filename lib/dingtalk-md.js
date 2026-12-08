/**
 * Turn an assistant reply into something readable in a DingTalk chat.
 *
 * A reply may carry `dsh-ui` fences — structured JSON the GUI renders as cards.
 * DingTalk renders Markdown (tables, code, headings) but not that JSON, so each
 * node is translated to plain Markdown here. Repairing the fence first follows
 * the GenUI renderer's own rules (see `./dsh-ui-fence.js`), and every node has a
 * readable fallback: a component this file does not know still contributes its
 * text instead of vanishing.
 */
import { isGenuiFence, readFenceSpec } from './dsh-ui-fence.js'

/** Keep one card from flooding the chat. */
const MAX_SPEC_NODES = 12

/** How deep nested card content is followed. */
const MAX_DEPTH = 4

/** Fields that carry prose, in the order worth showing. */
const TEXT_FIELDS = [
  'title', 'text', 'content', 'body', 'markdown', 'description', 'summary',
  'note', 'caption', 'label', 'question', 'prompt', 'value', 'name', 'answer',
]

/** Containers whose children are the content. */
const CONTAINERS = new Set(['grid', 'col', 'row', 'card', 'section', 'group', 'stack', 'tabs', 'accordion', 'timeline', 'compare', 'form', 'quiz', 'list'])

/** Components that only make sense visually; named instead of dumped. */
const VISUALS = new Set(['chart', 'echart', 'plot', 'map', 'mermaid', 'diagram', 'gantt', 'schedule', 'three', 'scene', 'image', 'video', 'sparkline', 'heatmap', 'treemap', 'sankey', 'radar', 'scatter'])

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
    const fence = /^\s*```\s*(\S*)\s*$/u.exec(lines[index])
    if (fence === null) {
      out.push(lines[index])
      continue
    }
    const label = fence[1]
    const card = isGenuiFence(label)
    const collected = collectBody(lines, index + 1, card)
    index = collected.lastIndex
    if (card || looksLikeSpec(collected.body.join('\n'))) {
      out.push(...renderSpec(collected.body.join('\n')))
      continue
    }
    out.push(...renderCode(collected.body))
  }
  return tidy(stripDanglingCards(out.join('\n')))
}

/**
 * Collect a fence body, honouring brackets for card fences.
 *
 * A card's JSON may contain a ``` sample inside a string value; a plain fence
 * scan would stop there and cut the JSON in half. For card fences the body ends
 * at the first closing fence seen with balanced brackets, or at the first fence
 * when the JSON never balances.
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
 * Render a card body.
 * @param {string} source Fence body.
 * @returns {string[]} Lines.
 */
function renderSpec(source) {
  const spec = readFenceSpec(source)
  if (spec === undefined) return salvage(source)
  const nodes = Array.isArray(spec) ? spec : Array.isArray(spec?.items) ? spec.items : [spec]
  const lines = []
  const title = textOf(spec?.title ?? spec?.heading)
  if (title !== '') lines.push(`**${title}**`)
  let used = 0
  for (const node of nodes) {
    if (used >= MAX_SPEC_NODES) {
      lines.push(`…（另有 ${nodes.length - used} 块未显示）`)
      break
    }
    const rendered = renderNode(node, 1)
    if (rendered.length > 0) {
      used += 1
      lines.push(...rendered)
    }
  }
  if (lines.length === 0) return salvage(source)
  return lines
}

/**
 * Translate one node.
 * @param {any} node One card entry.
 * @param {number} depth Nesting level.
 * @returns {string[]} Lines, empty when the node carries nothing readable.
 */
function renderNode(node, depth) {
  if (node === null || node === undefined || depth > MAX_DEPTH) return []
  if (typeof node === 'string') return node.trim() === '' ? [] : [`· ${oneLine(node)}`]
  if (typeof node !== 'object') return [`· ${oneLine(node)}`]
  const type = typeof node.type === 'string' ? node.type : ''

  if (type === 'table') return renderTable(node)
  if (type === 'code' || type === 'snippet' || type === 'pre') {
    const body = textOf(node.code ?? node.content ?? node.text ?? node.value)
    return body === '' ? [] : ['```', ...body.split('\n').slice(0, 20), '```']
  }
  if (type === 'callout' || type === 'note' || type === 'tip' || type === 'warning') {
    const title = textOf(node.title ?? node.label ?? node.heading)
    const body = asLines(textOf(node.content ?? node.text ?? node.body ?? node.markdown))
    return title === '' ? body : [`**${title}**`, ...body]
  }
  if (type === 'divider' || type === 'spacer') return []
  if (type === 'keyvalue' || type === 'key-value' || type === 'fields') {
    const pairs = asArray(node.pairs ?? node.items ?? node.fields)
    return pairs.map(pair => `· ${textOf(pair?.key ?? pair?.label ?? pair?.name)}：${oneLine(pair?.value ?? pair?.text ?? '')}`)
  }
  if (type === 'steps' || type === 'timeline') {
    const steps = asArray(node.steps ?? node.items ?? node.children)
    return steps.map((step, index) => `${index + 1}. ${oneLine(textOf(step?.title ?? step?.label ?? step?.text ?? step))}`)
  }
  if (type === 'choices' || type === 'select' || type === 'input') {
    const choices = asArray(node.choices ?? node.options)
    const labels = choices.map(choice => oneLine(textOf(choice?.label ?? choice?.text ?? choice))).filter(label => label !== '')
    const head = textOf(node.question ?? node.label ?? node.title)
    return labels.length === 0 ? tailText(node) : [[head === '' ? '可选' : head, labels.join(' / ')].join('：')]
  }
  if (type === 'stat' || type === 'badge' || type === 'progress') {
    const label = textOf(node.label ?? node.title ?? node.name)
    const value = textOf(node.value ?? node.percent ?? node.progress)
    const unit = textOf(node.unit ?? node.suffix)
    const line = [label, value === '' ? '' : `${value}${unit}`].filter(part => part !== '').join('：')
    return line === '' ? [] : [`· ${line}`]
  }
  if (CONTAINERS.has(type)) {
    const children = asArray(node.children ?? node.items ?? node.tabs ?? node.sections ?? node.steps)
    const lines = []
    const heading = textOf(node.title ?? node.label ?? node.heading)
    if (heading !== '') lines.push(`**${heading}**`)
    if (type === 'list') {
      for (const child of children) lines.push(`- ${oneLine(textOf(child?.text ?? child?.label ?? child))}`)
      if (lines.length > 0) return lines
    }
    for (const child of children) lines.push(...renderNode(child, depth + 1))
    if (lines.length > 0) return lines
  }
  if (VISUALS.has(type)) {
    const name = textOf(node.title ?? node.caption ?? node.label)
    return [`（${visualName(type)}${name === '' ? '' : `：${name}`}，形状在工作台里看）`]
  }
  // Any node may still be holding a labelled group of children (a tab, a slide,
  // a section): recurse before giving up on it.
  const nested = asArray(node.children ?? node.content ?? node.items ?? node.sections ?? node.tabs)
  if (nested.some(child => child !== null && typeof child === 'object')) {
    const heading = textOf(node.title ?? node.label ?? node.heading ?? node.name)
    const lines = heading === '' ? [] : [`**${heading}**`]
    for (const child of nested) lines.push(...renderNode(child, depth + 1))
    if (lines.length > 0) return lines
  }
  const text = tailText(node)
  if (text.length > 0) return text
  return type === '' ? [] : [`（${type}）`]
}

/**
 * Read whatever prose a node carries.
 * @param {any} node Card node.
 * @returns {string[]} Lines.
 */
function tailText(node) {
  const lines = []
  for (const field of TEXT_FIELDS) {
    const value = node?.[field]
    if (typeof value === 'string' && value.trim() !== '') lines.push(...asLines(value))
  }
  return lines.slice(0, 8)
}

/**
 * Render a table node as a Markdown table, which DingTalk does display.
 * @param {any} node Table node.
 * @returns {string[]} Markdown table lines.
 */
function renderTable(node) {
  const head = asArray(node.columns ?? node.header ?? node.headers).map(cell => cellText(cell))
  const rows = asArray(node.rows ?? node.data ?? node.records).map(row => asArray(row).map(cell => cellText(cell)))
  const width = Math.max(head.length, ...rows.map(row => row.length), 1)
  if (head.length === 0 && rows.length === 0) return tailText(node)
  const pad = (cells) => Array.from({ length: width }, (_, index) => cells[index] ?? '')
  const lines = []
  if (head.length > 0) {
    lines.push(`| ${pad(head).join(' | ')} |`)
    lines.push(`| ${pad(head).map(() => '---').join(' | ')} |`)
  }
  for (const row of rows.slice(0, 12)) lines.push(`| ${pad(row).join(' | ')} |`)
  if (rows.length > 12) lines.push(`…（另有 ${rows.length - 12} 行）`)
  return lines
}

/**
 * One table cell, safe inside a Markdown table.
 * @param {unknown} value Cell value.
 * @returns {string} Cell text with pipes escaped.
 */
function cellText(value) {
  return oneLine(textOf(value)).replace(/\|/gu, '\\|')
}

/**
 * Name a visual component in Chinese.
 * @param {string} type Node type.
 * @returns {string} A short noun.
 */
function visualName(type) {
  const names = {
    chart: '图表', echart: '图表', plot: '图', map: '地图', mermaid: '流程图', diagram: '结构图',
    gantt: '甘特图', schedule: '排期', three: '3D 场景', scene: '3D 场景', image: '图片',
    video: '视频', sparkline: '走势', heatmap: '热力图', treemap: '矩形树图', sankey: '桑基图',
    radar: '雷达图', scatter: '散点图',
  }
  return names[type] ?? '图'
}

/**
 * Recover what a broken card still says.
 *
 * Table columns and rows are read by pattern so a table the parser rejected
 * still arrives as a table; anything else falls back to its readable strings.
 * @param {string} source Fence body.
 * @returns {string[]} Lines.
 */
function salvage(source) {
  const lines = ['（卡片有一部分没读全，下面按能读到的还原）']
  const columnMatches = [...source.matchAll(/"columns"\s*:\s*\[([^\]]*)\]/gu)]
  const columns = columnMatches.at(-1)?.[1]
  const rowMatches = [...source.matchAll(/"rows"\s*:\s*\[\s*(\[[\s\S]*\])\s*\]/gu)]
  if (columns !== undefined) {
    const head = [...columns.matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map(match => match[1]).filter(cell => !cell.includes('…'))
    const rows = (rowMatches.at(-1)?.[1] === undefined ? [] : splitRows(rowMatches.at(-1)[1]))
      .filter(row => row.join('|') !== head.join('|'))
    const table = renderTable({ columns: head, rows })
    if (table.length > 0) lines.push(...table)
  }
  const pairs = [...source.matchAll(/"([^"]{1,30})"\s*:\s*"([^"]{1,400})"/gu)]
    .filter(match => !['type', 'title', 'tone', 'gap', 'lang'].includes(match[1]))
    .slice(0, 12)
  if (columns === undefined) {
    for (const [, key, value] of pairs) lines.push(`· ${key}：${value.replace(/\\n/gu, ' ')}`)
  }
  const code = /"code"\s*:\s*"((?:[^"\\]|\\.)*)"/u.exec(source)?.[1]
  if (code !== undefined && code !== '') lines.push('```', ...code.replace(/\\n/gu, '\n').split('\n').slice(0, 20), '```')
  if (lines.length === 1) lines.push(oneLine(source.replace(/[{}[\]"]/gu, ' ')).slice(0, 300))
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

/**
 * Read leftover card JSON that lost its fence.
 * @param {string} text Markdown without fences.
 * @returns {string} Markdown with those fragments rendered.
 */
function stripDanglingCards(text) {
  if (!looksLikeSpec(text)) return text
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return text
  const body = text.slice(start, end + 1)
  const spec = readFenceSpec(body)
  if (spec === undefined) {
    // Without a fence there is nothing to label this as a card: dropping the
    // fragment leaves the surrounding prose readable, while dumping its keys
    // would read as content.
    return `${dropJsonFragment(text.slice(0, start)).trimEnd()}\n\n${text.slice(end + 1).replace(/^\s*[\]},;]+/u, '').trimStart()}`.trim()
  }
  const rendered = renderSpec(body)
  const before = dropJsonFragment(text.slice(0, start))
  const after = text.slice(end + 1).replace(/^\s*[\]},;]+/u, '')
  return `${before.trimEnd()}\n\n${rendered.join('\n')}\n\n${after.trimStart()}`
}

/**
 * Whether a fragment reads as a card spec.
 * @param {string} source Candidate text.
 * @returns {boolean} True when it carries card keys.
 */
function looksLikeSpec(source) {
  return /"(items|columns|rows|pairs|type)"\s*:/u.test(source)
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
    if (/^[0-9A-Za-z_]{0,24}"\s*:/u.test(last) || /"[,\]]$/u.test(last)) lines.pop()
    else break
  }
  return lines.join('\n')
}

/**
 * Keep an ordinary code fence readable but bounded.
 * @param {string[]} body Fence body lines.
 * @returns {string[]} Lines including the fence markers.
 */
function renderCode(body) {
  const kept = body.slice(0, 20)
  if (body.length > kept.length) kept.push(`…（省 ${body.length - kept.length} 行）`)
  return ['```', ...kept, '```']
}

/**
 * Read a node's text field.
 * @param {unknown} value Any card field.
 * @returns {string} Plain text, empty when absent.
 */
function textOf(value) {
  return oneLine(value)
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
  if (typeof value === 'object') {
    for (const field of TEXT_FIELDS) {
      const inner = oneLine(value[field])
      if (inner !== '') return inner
    }
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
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
 * Split text into non-empty lines.
 * @param {string} text Source text.
 * @returns {string[]} Lines.
 */
function asLines(text) {
  return text === '' ? [] : text.split('\n').filter(line => line.trim() !== '')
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
  for (const line of lines) {
    if (/^\s*```/u.test(line)) fence = !fence
    const row = !fence && line.startsWith('|')
    const previous = out.at(-1)
    if (row && previous !== undefined && previous.trim() !== '' && !previous.startsWith('|')) out.push('')
    if (!row && previous !== undefined && previous.startsWith('|') && line.trim() !== '') out.push('')
    out.push(line)
  }
  return out.join('\n')
}

/**
 * Drop trailing spaces and doubled blank lines.
 * @param {string} text Markdown.
 * @returns {string} Tidied markdown.
 */
function tidy(text) {
  return spaceTables(text)
    .replace(/[ \t]+$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}