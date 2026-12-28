import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBridge } from '../lib/bridge.js'
import { resolveConfig } from '../lib/config.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} }

/** Wait until a predicate holds, failing the test after a second. */
async function until(predicate) {
  const deadline = Date.now() + 1_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const agent = { session: { id: 'sess-1', header: {} } }
const subagent = { session: { id: 'sess-2', header: { origin: 'subagent' } } }
const never = () => new Promise(() => {})

/** Install a bridge over recording fakes and hand back its two listeners. */
function harness(overrides = {}) {
  const sends = []
  const prompts = []
  const listeners = new Map()
  const ctx = {
    get: (name) => name === 'sessionController'
      ? { async prompt(request) { prompts.push(request) } }
      : undefined,
    on(name, listener, options) {
      listeners.set(name, { listener, options })
      return () => {}
    },
  }
  const transport = {
    async send(message) { sends.push(message) },
    async readNew(cursor) { return { messages: [], nextCursor: cursor } },
  }
  const config = resolveConfig({
    target: 'oc_test',
    push: { mode: 'dws', robotCode: 'robot-1' },
    read: { mode: 'none' },
    ...overrides,
  })
  const bridge = createBridge({ ctx, config, transport, logger, now: () => new Date(2026, 10, 27, 12, 0), unreadGraceMs: 10 })
  return {
    bridge,
    sends,
    prompts,
    approval: listeners.get('approval/request'),
    question: listeners.get('user-questions/request'),
    /** Commit one Session event, as the Host does after durability. */
    commit: (sessionId, event) => listeners.get('session/event').listener({ id: sessionId, header: {} }, event),
    tokenOf: (index) => /#([a-z][0-9a-z]{1,4})\b/.exec(sends[index].text)[1],
  }
}

/** One assistant message as the Session log stores it. */
const say = (seq, text) => ({ type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } } })
const turnEnd = (seq) => ({ type: 'turn/end', seq, data: { turn: 1 } })
const userSays = (seq) => ({ type: 'user/message', seq, data: { id: 'm1', source: { kind: 'user' }, content: [] } })

test('both listeners claim their slot ahead of the ordinary chain and stay global', () => {
  const h = harness()
  assert.equal(h.approval.options.prepend, true)
  assert.equal(h.approval.options.global, true)
  assert.equal(h.question.options.prepend, true)
  assert.equal(h.question.options.global, true)
  h.bridge.dispose()
})

test('a chat reply settles an approval while the workstation stays silent', async () => {
  const h = harness()
  const decided = h.approval.listener({ agent, toolName: 'bash', reason: 'rm -rf build' }, never)
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].text, /需要你批准/)
  assert.match(h.sends[0].text, /rm -rf build/)
  const token = h.tokenOf(0)

  await h.bridge.feed({ kind: 'user', text: `@机器人 #${token} 批准`, senderIds: ['me'] })
  assert.equal(await decided, 'allowed-once')
  assert.equal(h.bridge.pending(), 0)
  await until(() => h.sends.length === 2)
  assert.match(h.sends[1].text, /已批准/)
  h.bridge.dispose()
})

test('the workstation answer wins when it arrives first, and a late reply reads as stale', async () => {
  const h = harness()
  const decided = h.approval.listener({ agent, toolName: 'bash' }, async () => 'rejected')
  assert.equal(await decided, 'rejected')
  await until(() => h.sends.length === 1)
  const token = h.tokenOf(0)
  assert.equal(h.bridge.pending(), 0)

  await h.bridge.feed({ kind: 'user', text: `#${token} 批准`, senderIds: ['me'] })
  await until(() => h.sends.length === 2)
  assert.match(`${h.sends[1].title} ${h.sends[1].text}`, /已失效/)
  h.bridge.dispose()
})

test('a cancelled request releases its token', async () => {
  const h = harness()
  const controller = new AbortController()
  const decided = h.approval.listener({ agent, toolName: 'bash', signal: controller.signal }, never)
  await until(() => h.sends.length === 1)
  controller.abort()
  assert.equal(await decided, 'cancelled')
  assert.equal(h.bridge.pending(), 0)
  h.bridge.dispose()
})

test('a workstation with no answerer still waits for the chat', async () => {
  const h = harness()
  const decided = h.approval.listener({ agent, toolName: 'bash' }, () => Promise.reject(new Error('no answerer')))
  await until(() => h.sends.length === 1)
  await h.bridge.feed({ kind: 'user', text: `#${h.tokenOf(0)} 拒绝`, senderIds: ['me'] })
  assert.equal(await decided, 'rejected')
  h.bridge.dispose()
})

test('a numbered reply answers a question with the declared option label', async () => {
  const h = harness()
  const questions = [{ id: 'first', question: '先上哪个环境？', options: [{ label: '灰度' }, { label: '全量' }] }]
  const answered = h.question.listener({ agent, questions }, never)
  await until(() => h.sends.length === 1)
  await h.bridge.feed({ kind: 'user', text: `#${h.tokenOf(0)} 2`, senderIds: ['me'] })
  assert.deepEqual(await answered, { answers: [{ id: 'first', selected: ['全量'] }] })
  assert.equal(h.bridge.pending(), 0)
  h.bridge.dispose()
})

test('an unusable reply asks again and keeps the request pending', async () => {
  const h = harness()
  const questions = [{ id: 'first', question: '先上哪个环境？', options: [{ label: '灰度' }, { label: '全量' }] }]
  const answered = h.question.listener({ agent, questions }, never)
  await until(() => h.sends.length === 1)
  await h.bridge.feed({ kind: 'user', text: `#${h.tokenOf(0)} 9`, senderIds: ['me'] })
  await until(() => h.sends.length === 2)
  assert.match(h.sends[1].text, /没有第 9 个选项/)
  assert.equal(h.bridge.pending(), 1)
  await h.bridge.feed({ kind: 'user', text: `#${h.tokenOf(0)} 灰度`, senderIds: ['me'] })
  assert.deepEqual(await answered, { answers: [{ id: 'first', selected: ['灰度'] }] })
  h.bridge.dispose()
})

test('a subagent request stays in the workstation', async () => {
  const h = harness()
  let delegated = 0
  const outcome = await h.approval.listener({ agent: subagent, toolName: 'bash' }, async () => {
    delegated += 1
    return 'unavailable'
  })
  assert.equal(outcome, 'unavailable')
  assert.equal(delegated, 1)
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('includeSubagents forwards a subagent request too', async () => {
  const h = harness({ behavior: { includeSubagents: true } })
  const decided = h.approval.listener({ agent: subagent, toolName: 'bash' }, never)
  await until(() => h.sends.length === 1)
  await h.bridge.feed({ kind: 'user', text: `#${h.tokenOf(0)} 批准`, senderIds: ['me'] })
  assert.equal(await decided, 'allowed-once')
  h.bridge.dispose()
})

test('notify-only forwards the card and leaves the decision to the workstation', async () => {
  const h = harness({ behavior: { answerInChat: false } })
  const outcome = await h.approval.listener({ agent, toolName: 'bash' }, async () => 'allowed-once')
  assert.equal(outcome, 'allowed-once')
  await until(() => h.sends.length === 1)
  assert.equal(h.bridge.pending(), 0)
  h.bridge.dispose()
})

test('a bare reply is accepted only when tokens are optional and one request waits', async () => {
  const h = harness({ behavior: { requireToken: false } })
  const decided = h.approval.listener({ agent, toolName: 'bash' }, never)
  await until(() => h.sends.length === 1)
  await h.bridge.feed({ kind: 'user', text: '批准', senderIds: ['me'] })
  assert.equal(await decided, 'allowed-once')
  h.bridge.dispose()
})

test('a robot or tool message never settles anything', async () => {
  const h = harness()
  const decided = h.approval.listener({ agent, toolName: 'bash' }, never)
  await until(() => h.sends.length === 1)
  const token = h.tokenOf(0)
  await h.bridge.feed({ kind: 'robot', text: `#${token} 批准`, senderIds: ['robot'] })
  await h.bridge.feed({ kind: 'ai', text: `#${token} 批准`, senderIds: ['me'] })
  assert.equal(h.bridge.pending(), 1)
  await h.bridge.feed({ kind: 'user', text: `#${token} 批准`, senderIds: ['me'] })
  assert.equal(await decided, 'allowed-once')
  h.bridge.dispose()
})

test('an allowlist keeps a stranger from answering', async () => {
  const h = harness({ read: { mode: 'none', allowSenders: ['boss'] } })
  const decided = h.approval.listener({ agent, toolName: 'bash' }, never)
  await until(() => h.sends.length === 1)
  const token = h.tokenOf(0)
  await h.bridge.feed({ kind: 'user', text: `#${token} 批准`, senderIds: ['stranger'] })
  assert.equal(h.bridge.pending(), 1)
  await h.bridge.feed({ kind: 'user', text: `#${token} 批准`, senderIds: ['boss'] })
  assert.equal(await decided, 'allowed-once')
  h.bridge.dispose()
})

test('quiet hours keep a request in the workstation', async () => {
  const sends = []
  const listeners = new Map()
  const ctx = { get: () => undefined, on(name, listener) { listeners.set(name, listener); return () => {} } }
  const config = resolveConfig({
    target: 'oc_test',
    push: { robotCode: 'r' },
    read: { mode: 'none' },
    behavior: { quietHours: { enabled: true, start: '11:00', end: '13:00' } },
  })
  const bridge = createBridge({
    ctx,
    config,
    transport: { async send(message) { sends.push(message) }, async readNew(cursor) { return { messages: [], nextCursor: cursor } } },
    logger,
    now: () => new Date(2026, 10, 27, 12, 0),
  })
  const decided = listeners.get('approval/request')({ agent, toolName: 'bash' }, never)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(sends.length, 0)
  assert.equal(bridge.pending(), 0)
  void decided
  bridge.dispose()
})

test('dispose releases every waiting entry', async () => {
  const h = harness()
  const decided = h.approval.listener({ agent, toolName: 'bash' }, never)
  await until(() => h.sends.length === 1)
  h.bridge.dispose()
  assert.equal(h.bridge.pending(), 0)
  assert.equal(await decided, 'cancelled')
})

test('a decision asked in prose is forwarded and its reply becomes a user message', async () => {
  const h = harness()
  h.commit('sess-1', say(7, '都跑完了，33 个用例全过。\n\n要我直接把 0.1.0 发到 npm 吗？'))
  h.commit('sess-1', turnEnd(8))
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].text, /等你回一句/)
  assert.match(h.sends[0].text, /发到 npm/)
  const token = h.tokenOf(0)

  await h.bridge.feed({ kind: 'user', text: `#${token} 发吧，发 public`, senderIds: ['me'] })
  await until(() => h.prompts.length === 1)
  assert.equal(h.prompts[0].sessionId, 'sess-1')
  assert.equal(h.prompts[0].mode, 'queue')
  assert.deepEqual(h.prompts[0].content, [{ type: 'text', text: '发吧，发 public' }])
  assert.equal(h.bridge.pending(), 0)
  await until(() => h.sends.length === 2)
  assert.match(h.sends[1].text, /已发进会话/)
  h.bridge.dispose()
})

test('answering in the workstation retires the prose card', async () => {
  const h = harness()
  h.commit('sess-1', say(3, '待确认 等你拍板'))
  h.commit('sess-1', turnEnd(4))
  await until(() => h.sends.length === 1)
  const token = h.tokenOf(0)

  h.commit('sess-1', userSays(5))
  assert.equal(h.bridge.pending(), 0)
  await h.bridge.feed({ kind: 'user', text: `#${token} 那就这么办`, senderIds: ['me'] })
  await until(() => h.sends.length === 2)
  assert.match(`${h.sends[1].title} ${h.sends[1].text}`, /已失效/)
  assert.equal(h.prompts.length, 0)
  h.bridge.dispose()
})

test('a structured question already waiting suppresses the prose card', async () => {
  const h = harness()
  const questions = [{ id: 'q', question: '先上哪个？', options: [{ label: '灰度' }, { label: '全量' }] }]
  const answered = h.question.listener({ agent, questions }, never)
  await until(() => h.sends.length === 1)
  h.commit('sess-1', say(2, '顺便问一句，要不要我一起把文档改了？'))
  h.commit('sess-1', turnEnd(3))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.sends.length, 1)
  assert.equal(h.bridge.pending(), 1)
  await h.bridge.feed({ kind: 'user', text: `#${h.tokenOf(0)} 灰度`, senderIds: ['me'] })
  assert.deepEqual(await answered, { answers: [{ id: 'q', selected: ['灰度'] }] })
  h.bridge.dispose()
})

test('one assistant message is forwarded once', async () => {
  const h = harness()
  h.commit('sess-1', say(9, '要不要我顺手发版？'))
  h.commit('sess-1', turnEnd(10))
  h.commit('sess-1', turnEnd(11))
  await until(() => h.sends.length === 1)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.sends.length, 1)
  h.bridge.dispose()
})

test('a turn that decides nothing sends nothing', async () => {
  const h = harness()
  h.commit('sess-1', say(5, '已完成：测试全过、仓库已推送。'))
  h.commit('sess-1', turnEnd(6))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('prose forwarding can be turned off', async () => {
  const h = harness({ behavior: { textQuestions: false } })
  h.commit('sess-1', say(1, '要不要我现在发？'))
  h.commit('sess-1', turnEnd(2))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('a prose card carries the turn context and the working folder', async () => {
  const sends = []
  const listeners = new Map()
  const cwd = '/Users/chenkai2/data1/www/htdocs/dsh-superagent-dingtalk'
  const ctx = {
    get: (name) => name === 'sessionController' ? { async prompt() {} } : undefined,
    on(name, listener, options) { listeners.set(name, { listener, options }); return () => {} },
  }
  const config = resolveConfig({ target: 'oc_test', push: { robotCode: 'r' }, read: { mode: 'none' } })
  const bridge = createBridge({
    ctx,
    config,
    transport: { async send(message) { sends.push(message) }, async readNew(cursor) { return { messages: [], nextCursor: cursor } } },
    logger,
    now: () => new Date(2026, 10, 27, 12, 0),
  })
  const session = { id: 'session-f6026f2e', header: { cwd } }
  listeners.get('session/event').listener(session, say(4, [
    '重启后实测：走的是评估路径，不是 PR #4 的守卫。',
    '',
    'deferred 里那两张工单已结束却仍被当作归属，这也值得一起修。',
    '',
    '要我按这个修法派一个小 PR，还是你先在群里发一条消息确认？',
  ].join('\n')))
  listeners.get('session/event').listener(session, turnEnd(5))

  await until(() => sends.length === 1)
  const body = sends[0].text
  assert.match(body, /走的是评估路径/)
  assert.match(body, /deferred 里那两张工单/)
  assert.match(body, /工作目录：\/Users\/chenkai2/)
  // Without a title event the label falls back to the working folder, never a bare id.
  assert.match(body, /dsh-superagent-dingtalk/)
  bridge.dispose()
})

test('a message dropped by the allowlist is reported with the ids it carried', async () => {
  const warned = []
  const sends = []
  const listeners = new Map()
  const ctx = { get: () => undefined, on(name, listener) { listeners.set(name, { listener }); return () => {} } }
  const config = resolveConfig({
    target: 'oc_test', push: { robotCode: 'r' }, read: { mode: 'none', allowSenders: ['11561'] },
  })
  const bridge = createBridge({
    ctx,
    config,
    transport: { async send(m) { sends.push(m) }, async readNew(c) { return { messages: [], nextCursor: c } } },
    logger: { debug() {}, info() {}, warn: (...args) => warned.push(args.join(' ')), error() {} },
    now: () => new Date(2026, 10, 27, 12, 0),
  })
  const decided = listeners.get('approval/request').listener({ agent, toolName: 'bash' }, never)
  await until(() => sends.length === 1)

  // dws reports the operator's openDingTalkId, not the staff id in the config.
  await bridge.feed({ kind: 'user', text: `#${h_token(sends[0].text)} 批准`, senderIds: ['陈凯', 'DXiPwg5VWNUWUkiPlvHiPRo7IPYba46YLhmt'] })
  assert.equal(bridge.pending(), 1)
  await until(() => warned.length === 1)
  assert.match(warned[0], /DXiPwg5VWNUWUkiPlvHiPRo7IPYba46YLhmt/)
  assert.match(warned[0], /11561/)

  await bridge.feed({ kind: 'user', text: `#${h_token(sends[0].text)} 批准`, senderIds: ['11561'] })
  assert.equal(await decided, 'allowed-once')
  bridge.dispose()
})

test('a reply that names no card gets one line back instead of silence', async () => {
  const h = harness({ behavior: { requireToken: true } })
  const first = h.approval.listener({ agent, toolName: 'bash' }, never)
  await until(() => h.sends.length === 1)
  const second = h.question.listener({ agent, questions: [{ id: 'q', question: '继续？', options: [{ label: '是' }, { label: '否' }] }] }, never)
  await until(() => h.sends.length === 2)

  await h.bridge.feed({ kind: 'user', text: '批准', senderIds: ['me'] })
  await until(() => h.sends.length === 3)
  assert.match(h.sends[2].title, /没有对上任何待决策/)
  assert.equal(h.bridge.pending(), 2)

  await h.bridge.feed({ kind: 'user', text: `#${h.tokenOf(0)} 批准`, senderIds: ['me'] })
  assert.equal(await first, 'allowed-once')
  await h.bridge.feed({ kind: 'user', text: `#${h.tokenOf(1)} 1`, senderIds: ['me'] })
  assert.deepEqual(await second, { answers: [{ id: 'q', selected: ['是'] }] })
  h.bridge.dispose()
})

test('a bare reply settles the only waiting card by default', async () => {
  const h = harness()
  const decided = h.approval.listener({ agent, toolName: 'bash' }, never)
  await until(() => h.sends.length === 1)
  await h.bridge.feed({ kind: 'user', text: '批准', senderIds: ['me'] })
  assert.equal(await decided, 'allowed-once')
  h.bridge.dispose()
})

/** Read the token out of a rendered card. */
function h_token(text) {
  return /#([a-z][0-9a-z]{1,4})\b/.exec(text)[1]
}

const at = (seq, time) => ({ type: 'assistant/message', seq, time, data: { message: { content: [{ type: 'text', text: '都做完了。' }] } } })
const start = (turn, time) => ({ type: 'turn/start', seq: 0, time, data: { turn } })
const end = (turn, time, kind = 'completed', extra = {}) => ({ type: 'turn/end', seq: 0, time, data: { turn, reason: { kind, ...extra } } })

test('a finished turn is announced without asking for an answer', async () => {
  const h = harness()
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', at(1, 40_000))
  h.commit('sess-1', end(1, 61_000))
  await until(() => h.sends.length === 1)
  const body = h.sends[0].text
  assert.match(body, /✅ 跑完了/)
  assert.match(body, /本轮耗时：1 分 0 秒/)
  assert.match(body, /都做完了/)
  assert.match(body, /不需要回复/)
  assert.doesNotMatch(body, /#[a-z][0-9a-z]{1,4}/)
  h.bridge.dispose()
})

test('a short turn stays quiet by default', async () => {
  const h = harness()
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', at(1, 2_000))
  h.commit('sess-1', end(1, 3_000))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('a failed turn says why', async () => {
  const h = harness()
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', end(1, 60_000, 'error', { error: { message: 'provider said no' } }))
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].text, /❌ 跑挂了/)
  assert.match(h.sends[0].title, /跑挂了/)
  assert.match(h.sends[0].text, /provider said no/)
  h.bridge.dispose()
})

test('a cancelled turn is not announced', async () => {
  const h = harness()
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', end(1, 60_000, 'aborted'))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('a turn that already asked a decision does not also announce completion', async () => {
  const h = harness({ behavior: { completionMinSeconds: 0 } })
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', say(2, '要我发版吗？'))
  h.commit('sess-1', end(1, 60_000))
  await until(() => h.sends.length === 1)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.sends.length, 1)
  assert.match(h.sends[0].text, /等你回一句/)
  h.bridge.dispose()
})

test('completion notices can be turned off', async () => {
  const h = harness({ behavior: { completionNotify: false, completionMinSeconds: 0 } })
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', end(1, 60_000))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('a completion card translates card fences instead of pasting JSON', async () => {
  const h = harness({ behavior: { completionMinSeconds: 0 } })
  const reply = [
    '做完了。',
    '',
    '```dsh-ui',
    JSON.stringify({ items: [{ type: 'keyvalue', pairs: [{ key: '版本', value: '0.4.0' }] }] }),
    '```',
  ].join('\n')
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', say(1, reply))
  h.commit('sess-1', end(1, 60_000))
  await until(() => h.sends.length === 1)
  const body = h.sends[0].text
  assert.match(body, /· 版本：0\.4\.0/)
  assert.doesNotMatch(body, /"type"|dsh-ui/)
  h.bridge.dispose()
})

test('unread mode stays silent for a turn that ends while the row is being read', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  // 读数已挂上（空流即可）：完成通知交给读数驱动
  h.bridge.attachReadingState({ async *follow() {} })
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', end(1, 60_000, 'completed'))
  // 完成通知由读数驱动：turn/end 自己不发
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('unread mode sends one card when the completion stays unread', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { cwd: '/tmp/main' } }) })
  const records = []
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'sess-1', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].text, /✅ 跑完了/)
  records.push(h.sends[0].title)
  h.bridge.dispose()
})

test('unread mode drops the card when the completion is read inside the grace period', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  // 读者正看着这个会话：turn/end 之后客户端立刻 acknowledge，先于宽限期
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'sess-1', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
      await new Promise(resolve => setTimeout(resolve, 3))
      yield { type: 'changed', state: { sessionId: 'sess-1', completedTurn: 1, readTurn: 1, failed: false, manualUnread: false } }
    },
  })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('unread mode reports a failed completion with the failure tone', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { cwd: '/tmp/main' } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'sess-1', completedTurn: 1, readTurn: 0, failed: true, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].text, /❌ 跑挂了/)
  assert.match(h.sends[0].title, /跑挂了/)
  h.bridge.dispose()
})

test('unread mode without the Host service still falls back to the timed notice', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', end(1, 60_000, 'completed'))
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].text, /✅ 跑完了/)
  h.bridge.dispose()
})

test('unread mode skips a subagent completion when subagents are excluded', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  // 子代理会话：origin === 'subagent'
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { origin: 'subagent', cwd: '/tmp/sub' } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'child-1', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('unread mode reads delegation depth when a header has no origin', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { delegationDepth: 2 } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'grand-1', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('unread mode still reports a top-level completion', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { cwd: '/tmp/main' } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'main-1', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].text, /✅ 跑完了/)
  h.bridge.dispose()
})

test('unread mode reports a subagent completion when subagents are included', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true, includeSubagents: true } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { origin: 'subagent' } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'child-2', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 1)
  h.bridge.dispose()
})

test('a card is titled from the injected title service', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionQuery({ async readTitle(id) { return { title: `会话标题-${id}` } } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { cwd: '/tmp/main' } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'main-2', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].title, /会话标题-main-2/)
  h.bridge.dispose()
})

test('without the title service the card falls back to the directory name', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { cwd: '/Users/me/proj-x' } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'main-3', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 1)
  assert.match(h.sends[0].title, /proj-x/)
  h.bridge.dispose()
})

test('unread mode stays quiet for a Session it cannot resolve', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  // 没有会话目录：无法判断是不是顶层会话，就不推
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'unknown-1', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('one unread episode produces one card, and reading it re-arms the notice', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { cwd: '/tmp/main' } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'main-9', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
      await new Promise(resolve => setTimeout(resolve, 40))
      // 又跑完一轮，但上一条还没读
      yield { type: 'changed', state: { sessionId: 'main-9', completedTurn: 2, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 1)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(h.sends.length, 1, '同一段未读只推一次')
  h.bridge.dispose()
})

test('a Session id prefix can be ignored', async () => {
  const h = harness({
    behavior: { completionOnlyUnread: true, ignoreSessionIdPrefixes: ['orchestrator-'] },
  })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { cwd: '/tmp/superagent' } }) })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'orchestrator-1', completedTurn: 1, readTurn: 0, failed: false, manualUnread: false } }
    },
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(h.sends.length, 0)
  h.bridge.dispose()
})

test('a provider failure is reported even while the previous notice is still unread', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionCatalog({ get: (id) => ({ id, header: { cwd: '/tmp/main' } }) })
  const piError = '模型供应商5分钟没有输出内容，连接已超时断开'
  h.commit('sess-1', start(1, 1_000))
  h.commit('sess-1', { type: 'turn/end', time: 60_000, data: { turn: 1, reason: { kind: 'error', error: { message: piError, code: 'PI_AI_ERROR' } } } })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'sess-1', completedTurn: 1, readTurn: 0, failed: true, manualUnread: false } }
      await new Promise(resolve => setTimeout(resolve, 20))
      // 再失败一次：上一张还没读，也必须再报
      yield { type: 'changed', state: { sessionId: 'sess-1', completedTurn: 2, readTurn: 0, failed: true, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 2)
  assert.match(h.sends[0].text, /❌ 跑挂了/)
  assert.match(h.sends[1].text, /PI_AI_ERROR/)
  h.bridge.dispose()
})

test('a failed subagent card names the parent conversation it belongs to', async () => {
  const h = harness({ behavior: { completionOnlyUnread: true } })
  h.bridge.attachSessionQuery({
    async readSession(id) {
      return {
        session: { id, cwd: '/x/mimir', parentSession: 'session-parent-1', origin: 'subagent', delegationDepth: 1 },
        events: [{ type: 'subagent/descriptor', data: { label: '实现慢查询三类数据源客户端' } }],
      }
    },
    async readTitle(id) {
      return id === 'session-parent-1' ? { title: '帮忙查一下慢查询' } : undefined
    },
  })
  h.bridge.attachReadingState({
    async *follow() {
      yield { type: 'baseline', items: [] }
      yield { type: 'changed', state: { sessionId: 'child-459b', completedTurn: 1, readTurn: 0, failed: true, manualUnread: false } }
    },
  })
  await until(() => h.sends.length === 1)
  const card = h.sends[0]
  assert.match(card.title, /跑挂了 · 实现慢查询三类数据源客户端/)
  assert.match(card.text, /父会话：帮忙查一下慢查询（session-pare…?）?/)
  assert.match(card.text, /工作目录：\/x\/mimir/)
  h.bridge.dispose()
})
