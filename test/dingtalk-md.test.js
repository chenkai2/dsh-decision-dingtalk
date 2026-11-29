import assert from 'node:assert/strict'
import test from 'node:test'
import { toDingTalk } from '../lib/dingtalk-md.js'

test('a plain reply passes through, minus doubled blank lines', () => {
  assert.equal(toDingTalk('第一段\n\n\n第二段\n'), '第一段\n\n第二段')
})

test('a keyvalue card becomes dot lines', () => {
  const text = '改完了。\n\n```dsh-ui\n{"items":[{"type":"keyvalue","pairs":[{"key":"版本","value":"0.4.0"},{"key":"用例","value":"57 个"}]}]}\n```'
  const out = toDingTalk(text)
  assert.match(out, /· 版本：0\.4\.0/)
  assert.match(out, /· 用例：57 个/)
  assert.doesNotMatch(out, /dsh-ui|"type"/)
})

test('a table card becomes a header plus rows', () => {
  const spec = { items: [{ type: 'table', columns: ['项', '结果'], rows: [['进程', '20:02 启动'], ['结果', '被忽略']] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /（表：项 \| 结果）/)
  assert.match(out, /· 进程 ｜ 20:02 启动/)
  assert.match(out, /· 结果 ｜ 被忽略/)
})

test('a callout keeps its title and body', () => {
  const spec = { items: [{ type: 'callout', tone: 'success', title: '改了什么', content: '**不再**手填 id' }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /\*\*改了什么\*\*/)
  // 卡片正文里的强调原样保留，钉钉 markdown 会渲染它
  assert.match(out, /\*\*不再\*\*手填 id/)
})

test('a code node stays a code fence', () => {
  const spec = { items: [{ type: 'code', code: '设置 → 「等你决策 · 钉钉」' }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /```\n设置 → 「等你决策 · 钉钉」\n```/)
})

test('visual blocks are named, not dumped', () => {
  const spec = { items: [{ type: 'chart', title: '每日决策数' }] }
  assert.match(toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```'), /（图表：每日决策数，形状在工作台里看）/)
})

test('a broken spec degrades to one line', () => {
  const out = toDingTalk('前一句\n\n```dsh-ui\n{"items":[ oops\n```\n后一句')
  assert.match(out, /结构化卡片/)
  assert.match(out, /前一句/)
  assert.match(out, /后一句/)
})

test('an ordinary code fence is kept, bounded', () => {
  const body = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')
  const out = toDingTalk('```js\n' + body + '\n```')
  assert.match(out, /line 20/)
  assert.doesNotMatch(out, /line 21/)
  assert.match(out, /省 10 行/)
})

test('nested card children still render', () => {
  const spec = { items: [{ type: 'card', title: '容器', children: [{ type: 'keyvalue', pairs: [{ key: 'a', value: '1' }] }] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /\*\*容器\*\*/)
  assert.match(out, /· a：1/)
})

test('too many nodes are capped with a count', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ type: 'keyvalue', pairs: [{ key: `k${i}`, value: i }] }))
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify({ items }) + '\n```')
  assert.match(out, /另有 8 块未显示/)
})
