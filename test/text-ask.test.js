import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assistantText, looksLikeAsk } from '../lib/text-ask.js'

const samples = {
  install: '要我直接装一套（dsh-notify-me + 侧边栏 chip）先跑起来，还是先把钉钉那条打通？',
  script: '要我现在就写一份「改前 commit → 改 → reindex → 验证召回」的可复用脚本吗？那个卡住的演示文件大概几分钟后就能清掉。',
  pending: '待确认 等你拍板',
  confirm: '这两处都改完了，请确认后我合入 release。',
  explicit: '以上都验证过了。需要我把这一版发到 npm 吗？',
}

test('an ask at the end of a turn is recognized', () => {
  for (const [name, text] of Object.entries(samples)) {
    const verdict = looksLikeAsk(text)
    assert.equal(verdict.ask, true, `${name} should ask`)
    assert.ok(verdict.summary.length > 0)
    assert.ok(verdict.summary.length <= 401)
  }
})

test('the forwarded sentence is the one carrying the ask', () => {
  const verdict = looksLikeAsk('都跑完了，4 组变异全红过。\n\n要我直接装一套先跑起来，还是先把钉钉那条打通？')
  assert.match(verdict.summary, /要我直接装一套/)
  assert.doesNotMatch(verdict.summary, /变异全红过/)
})

test('a report without an ask is not forwarded', () => {
  for (const text of [
    '完成：插件已装好、测试 33 个全过、仓库已推送。',
    '以上。',
    '谢谢。',
    '',
    '```\n要不要？\n```',
    'Nothing left to decide here, done.',
  ]) {
    assert.equal(looksLikeAsk(text).ask, false, JSON.stringify(text))
  }
})

test('english asks are recognized too', () => {
  assert.equal(looksLikeAsk('The branch is ready. Should I merge it into release?').ask, true)
  assert.equal(looksLikeAsk('All checks passed; awaiting your review.').ask, true)
  assert.equal(looksLikeAsk('Merged into master.').ask, false)
})

test('assistant text is collected from text blocks only', () => {
  const message = {
    content: [
      { type: 'text', text: '第一段' },
      { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
      { type: 'text', text: '第二段' },
    ],
  }
  assert.equal(assistantText(message), '第一段\n第二段')
  assert.equal(assistantText({}), '')
  assert.equal(assistantText(undefined), '')
})
test('the card keeps the reasoning that led to the question', () => {
  const text = [
    '**重启后实测**',
    '',
    '| 项 | 结果 |',
    '| 进程 | 20:02:10 启动，环境无 DSH_PROFILE_DIR |',
    '| 我发的测试 | @陈凯 看一下 tap.e.weibo.com 这个项目的 README |',
    '| 结果 | ❌ 仍被忽略，但路径不同：走的是评估路径 |',
    '',
    'deferred 里那两张工单已结束却仍被当作「这条消息可能属于它们」——这也值得一起修。',
    '',
    '要我按这个修法派一个小 PR（复合并发守卫到两条路径 + 结束工单不参与归属），还是你先在群里发一条消息确认不是我这里的发送方式导致的？',
  ].join('\n')
  const verdict = looksLikeAsk(text)
  assert.equal(verdict.ask, true)
  assert.match(verdict.context, /重启后实测/)
  assert.match(verdict.context, /deferred 里那两张工单/)
  assert.match(verdict.context, /要你|要我按这个修法/)
  assert.ok(verdict.context.length <= 1200)
})

test('the question itself is kept as the one-line pointer', () => {
  const verdict = looksLikeAsk('先修 A，再修 B。\n\n要不要我现在就派个小 PR？')
  assert.match(verdict.summary, /要不要我现在就派个小 PR/)
  assert.doesNotMatch(verdict.summary, /先修 A/)
})

test('a reply truncated inside a card fence does not read as an ask', () => {
  // 真实样本：模型输出在围栏中间被截断，JSON 里恰好有「要不要发 0.x.y」
  const text = '0.4.7 我确认过了：确实已经在 npm 上。\n\n```dsh-ui\n{"items":[{"content":"要不要发 0.x.y」只覆盖当批'
  assert.equal(looksLikeAsk(text).ask, false)
})

test('a question inside a card value is not an ask, but the prose question after it is', () => {
  const text = '先说结论。\n\n```dsh-ui\n{"items":[{"type":"keyvalue","pairs":[{"key":"要不要发","value":"描述"}]}]}\n```\n\n要我合并 **#23** 吗？'
  const ask = looksLikeAsk(text)
  assert.equal(ask.ask, true)
  assert.match(ask.summary, /要我合并/)
  assert.doesNotMatch(ask.summary, /"key"|"type"/)
  assert.doesNotMatch(ask.context, /"key":|"type":/)
})
