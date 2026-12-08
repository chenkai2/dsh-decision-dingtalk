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

test('a table card becomes a Markdown table, which DingTalk renders', () => {
  const spec = { items: [{ type: 'table', columns: ['项', '结果'], rows: [['进程', '20:02 启动'], ['结果', '被忽略']] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /^\| 项 \| 结果 \|$/mu)
  assert.match(out, /^\| --- \| --- \|$/mu)
  assert.match(out, /^\| 进程 \| 20:02 启动 \|$/mu)
  assert.match(out, /^\| 结果 \| 被忽略 \|$/mu)
})

test('a card whose key landed inside an array still renders as a table', () => {
  // 真实出现的坏形态：{"columns":[…],["rows":[…]],"type":"table"}
  const broken = '{"items":[{"columns":["MR","结论"],["rows":[["!140","可以合并"],["!142","可以合并"]],"type":"table"}]}'
  const out = toDingTalk('```dsh-ui\n' + broken + '\n```')
  assert.match(out, /^\| MR \| 结论 \|$/mu)
  assert.match(out, /^\| !140 \| 可以合并 \|$/mu)
  assert.match(out, /^\| !142 \| 可以合并 \|$/mu)
  assert.doesNotMatch(out, /已省略|显示不了/)
})

test('an unrepairable card is salved as a table or bullets, never dropped', () => {
  const broken = '{"items":[{"columns":["A","B"],["rows":[["1","2"]]}]'  // 少了闭合，修复也救不回来
  const out = toDingTalk('```dsh-ui\n' + broken + '\n```')
  assert.match(out, /按能读到的还原/)
  assert.match(out, /\| A \| B \|/)
  assert.doesNotMatch(out, /钉钉里显示不了/)
})

test('a cell containing a pipe does not break the table', () => {
  const spec = { items: [{ type: 'table', columns: ['x'], rows: [['a|b']] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /^\| a\\\|b \|$/mu)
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

test('a broken spec keeps its neighbours and says what it salvaged', () => {
  const out = toDingTalk('前一句\n\n```dsh-ui\n{"items":[ oops\n```\n后一句')
  assert.match(out, /卡片有一部分没读全/)
  assert.match(out, /前一句/)
  assert.match(out, /后一句/)
  assert.doesNotMatch(out, /显示不了|已省略/)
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

test('a card whose fence was cut off still renders its table and code', () => {
  // 截图里的真实形态：尾部截断把 ```dsh-ui 切掉，只剩 "nt": 开头的裸 JSON
  const mangled = '示意。\n\nnt":"连炸四张卡 {"columns":[…],"rows":[[…]]},{"type":"table","columns":["改法","现在的行为"],"rows":[["容错解析","只修键名落进数组的形态"],["内容打捞","按模式捞 columns/rows"]]},{"type":"code","code":"npm test \\n73 个用例"}]\n\n状态分两段。'
  const out = toDingTalk(mangled)
  assert.match(out, /^示意。$/mu)
  assert.match(out, /^\| 改法 \| 现在的行为 \|$/mu)
  assert.match(out, /^\| 容错解析 \| 只修键名落进数组的形态 \|$/mu)
  assert.match(out, /```\nnpm test\n73 个用例\n```/)
  assert.match(out, /状态分两段。/)
  // 裸 JSON 一格都不许漏出来
  assert.doesNotMatch(out, /"type"\s*:|"columns"\s*:|\[\[/)
  // 表头不许被当成一行数据重复
  assert.equal(out.split('| 改法 | 现在的行为 |').length - 1, 1)
})

test('an unterminated card fence never dumps its JSON as prose', () => {
  const out = toDingTalk('前一句\n\n```dsh-ui\n{"items":[{"type":"keyvalue","pairs":[{"key":"a","value":"1"}]}]}')
  assert.match(out, /· a：1/)
  assert.doesNotMatch(out, /"type"|"pairs"/)
})

test('a table is isolated by blank lines so DingTalk renders it as a table', () => {
  const out = toDingTalk('**结论**\n\n```dsh-ui\n{"items":[{"type":"table","columns":["项","结果"],"rows":[["A","1"]]}]}\n```\n\n后面还有一句')
  const lines = out.split('\n')
  const head = lines.findIndex(line => line.startsWith('| 项 |'))
  assert.ok(head > 0)
  assert.equal(lines[head - 1], '', '表头前必须有空行')
  assert.equal(lines.at(-1), '后面还有一句')
  assert.equal(lines.at(-2), '', '表格后与正文之间必须有空行')
})

test('table rows stay adjacent, without blank lines between them', () => {
  const spec = { items: [{ type: 'table', columns: ['a'], rows: [['1'], ['2'], ['3']] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.doesNotMatch(out, /\|\n\n\|/u)
})

test('a code fence inside a table cell does not split the table', () => {
  const spec = { items: [{ type: 'table', columns: ['a'], rows: [['```x```']] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /^\| ```x``` \|$/mu)
})

test('a card that stopped two closers early still renders', () => {
  // 真实形态：{"items":[{…}]} 少了外层的 ]}
  const out = toDingTalk('```dsh-ui\n{"items":[{"type":"keyvalue","pairs":[{"key":"巡检","value":"每 15 分钟"}]}\n```')
  assert.match(out, /· 巡检：每 15 分钟/)
  assert.doesNotMatch(out, /JSON 不完整/)
})

test('a code fence inside a card value does not cut the card short', () => {
  const spec = { items: [{ type: 'keyvalue', pairs: [{ key: '战报样例', value: '```\n🏆 赢了！\n```' }] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /· 战报样例：/)
  assert.match(out, /🏆 赢了！/)
  assert.doesNotMatch(out, /JSON 不完整/)
})

test('a broken card ends at its own fence, not past it', () => {
  const out = toDingTalk('前一句\n\n```dsh-ui\n{"items":[{"type":"keyvalue","pairs":[{"key":"a","value":"1"}]}\n```\n后一句')
  assert.match(out, /· a：1/)
  assert.match(out, /后一句/)
  assert.doesNotMatch(out, /```/u)
})

test('a grid/col nesting still yields its content', () => {
  const spec = { items: [{ type: 'grid', children: [
    { type: 'col', children: [{ type: 'keyvalue', pairs: [{ key: '版本', value: '0.3.7' }] }] },
    { type: 'col', children: [{ type: 'stat', label: '用例', value: 87 }] },
  ] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /· 版本：0\.3\.7/)
  assert.match(out, /· 用例：87/)
  assert.doesNotMatch(out, /无法转成文字|（grid）|（col）/u)
})

test('tabs, timeline and steps keep their text', () => {
  const tabs = { items: [{ type: 'tabs', tabs: [
    { label: '第一页', content: [{ type: 'text', text: '甲' }] },
    { label: '第二页', content: [{ type: 'text', text: '乙' }] },
  ] }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(tabs) + '\n```')
  assert.match(out, /第一页/)
  assert.match(out, /甲/)
  assert.match(out, /乙/)
})

test('an unknown component still contributes its text', () => {
  const spec = { items: [{ type: 'something-new', title: '新组件', text: '这是它说的话' }] }
  const out = toDingTalk('```dsh-ui\n' + JSON.stringify(spec) + '\n```')
  assert.match(out, /新组件/)
  assert.match(out, /这是它说的话/)
  assert.doesNotMatch(out, /（something-new）/u)
})

test('a fence label with trailing punctuation is still a card', () => {
  const out = toDingTalk('```dsh-ui>\n{"items":[{"type":"keyvalue","pairs":[{"key":"a","value":"1"}]}]}\n```')
  assert.match(out, /· a：1/)
})

test('a table whose rows closer was dropped still renders its rows', () => {
  const broken = '```dsh-ui\n{"title":"修了什么","items":[{"type":"table","columns":["问题","修法"],"rows":[["甲","乙"],["丙","丁"]}\n```'
  const out = toDingTalk(broken)
  assert.match(out, /\| 甲 \| 乙 \|/)
  assert.match(out, /\| 丙 \| 丁 \|/)
  assert.doesNotMatch(out, /没读全/)
})
