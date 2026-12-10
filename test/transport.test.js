import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capBody, createTransport, dwsTime, parseDwsTime } from '../lib/transport.js'
import { resolveConfig } from '../lib/config.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} }

/** Install a fake `dws` that records sends and replays one list page. */
function fakeDws() {
  const dir = mkdtempSync(join(tmpdir(), 'decision-dingtalk-'))
  const log = join(dir, 'args.log')
  const reply = join(dir, 'reply.json')
  const script = join(dir, 'dws')
  writeFileSync(script, `#!/bin/sh
if [ "$1" = "chat" ] && [ "$3" = "list" ]; then
  cat "$FAKE_DWS_REPLY"
  exit 0
fi
if [ "$1" = "chat" ] && [ "$3" = "send-by-bot" ]; then
  printf '%s\\n' "$@" >> "$FAKE_DWS_LOG"
  exit 0
fi
if [ "$1" = "chat" ] && [ "$3" = "send" ]; then
  printf '%s\\n' "$@" >> "$FAKE_DWS_LOG"
  exit 0
fi
echo "unexpected argv: $*" >&2
exit 2
`)
  chmodSync(script, 0o755)
  writeFileSync(log, '')
  writeFileSync(reply, '{"messages":[],"hasMore":false}')
  process.env.FAKE_DWS_LOG = log
  process.env.FAKE_DWS_REPLY = reply
  return { script, log, reply, read: () => readFileSync(log, 'utf8') }
}

test('a send reaches the bot of the configured conversation', async () => {
  const fake = fakeDws()
  const config = resolveConfig({ target: 'oc_42', push: { mode: 'dws', dws: fake.script, robotCode: 'ding7' }, read: { mode: 'none' } })
  const transport = createTransport(config, logger)
  await transport.send({ title: '需要你批准 · 测试', text: '正文' })
  const argv = fake.read().split('\n').filter(Boolean)
  assert.deepEqual(argv.slice(0, 6), ['chat', 'message', 'send-by-bot', '--robot-code', 'ding7', '--conversation-id'])
  assert.equal(argv[6], 'oc_42')
  assert.ok(argv.includes('--title'))
  assert.ok(argv.includes('需要你批准 · 测试'))
  assert.ok(argv.includes('--text'))
  assert.ok(argv.includes('正文'))
})

test('a private target sends with --users and reads with --user', async () => {
  const fake = fakeDws()
  const config = resolveConfig({ target: { kind: 'user', id: 'u_9' }, push: { mode: 'dws', dws: fake.script, robotCode: 'r' }, read: { mode: 'dws', dws: fake.script } })
  const transport = createTransport(config, logger)
  await transport.send({ title: 't', text: 'x' })
  const sent = fake.read().split('\n').filter(Boolean)
  assert.equal(sent[5], '--users')
  assert.equal(sent[6], 'u_9')

  const page = await transport.readNew('2026-11-27 12:00:00')
  assert.deepEqual(page.messages, [])
  assert.equal(page.nextCursor, '2026-11-27 12:00:00')
})

test('a read normalizes people, robots, and tool-sent messages, and advances the cursor', async () => {
  const fake = fakeDws()
  writeFileSync(fake.reply, JSON.stringify({
    hasMore: false,
    messages: [
      { messageId: 'm1', createTime: '2026-11-27 12:00:01', sender: '陈凯', senderId: 'staff1', sendType: 'user', text: '#a1b2 批准' },
      { messageId: 'm2', createTime: '2026-11-27 12:00:02', sender: '机器人', sendType: 'robot', text: '收到' },
      { messageId: 'm3', createTime: '2026-11-27 12:00:03', sender: '陈凯', senderId: 'staff1', sendType: 'user', messageAiSendFlag: 'DWS', text: '#a1b2 拒绝' },
      { messageId: 'm4', createTime: '2026-11-27 12:00:04', sender: '同事', senderId: 'staff2', sendType: 'user', text: '我也在' },
    ],
  }))
  const config = resolveConfig({ target: 'oc_42', push: { mode: 'dws', dws: fake.script, robotCode: 'r' }, read: { mode: 'dws', dws: fake.script } })
  const transport = createTransport(config, logger)
  const page = await transport.readNew('2026-11-27 12:00:00')
  assert.deepEqual(page.messages.map(message => message.kind), ['user', 'robot', 'ai', 'user'])
  assert.deepEqual(page.messages[0].senderIds, ['陈凯', 'staff1'])
  assert.equal(page.messages[0].text, '#a1b2 批准')
  assert.equal(page.nextCursor, '2026-11-27 12:00:04')
})

test('dws times survive the round trip through Shanghai wall clock', () => {
  const instant = new Date('2026-11-27T04:30:05Z')
  const formatted = dwsTime(instant)
  assert.equal(formatted, '2026-11-27 12:30:05')
  assert.equal(parseDwsTime(formatted), '2026-11-27T04:30:05.000Z')
  assert.equal(parseDwsTime('2026-11-27T12:30:05+08:00'), '2026-11-27T04:30:05.000Z')
})
test('a body over the ceiling is cut at a line break', () => {
  const body = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行的内容稍微长一点点`).join('\n')
  const capped = capBody(body, 400)
  assert.ok(capped.length <= 400 + 20)
  assert.match(capped, /…（超长已截断）$/)
  // 切在换行处，不留半行
  const keptLines = capped.replace(/\n…（超长已截断）$/u, '').split('\n')
  assert.ok(keptLines.every(line => /^第 \d+ 行的内容稍微长一点点$/u.test(line)))
})

test('a body within the ceiling is untouched', () => {
  assert.equal(capBody('短消息', 100), '短消息')
})

test('a dead webhook token is explained instead of copied verbatim', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('{"errcode":300005,"errmsg":"token is not exist"}', { status: 200 })
  try {
    const transport = createTransport(resolveConfig({
      target: 'oc_x',
      push: { mode: 'webhook', webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=nope' },
      read: { mode: 'none' },
    }), { warn() {}, info() {}, debug() {} })
    await assert.rejects(
      () => transport.send({ title: 't', text: 'x' }),
      /access_token 无效或已被重置/u,
    )
  } finally {
    globalThis.fetch = original
  }
})

test('a signature mismatch is explained', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('{"errcode":310000,"errmsg":"sign not match"}', { status: 200 })
  try {
    const transport = createTransport(resolveConfig({
      target: 'oc_x',
      push: { mode: 'webhook', webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=x', signingKey: 'k' },
      read: { mode: 'none' },
    }), { warn() {}, info() {}, debug() {} })
    await assert.rejects(() => transport.send({ title: 't', text: 'x' }), /签名校验失败/u)
  } finally {
    globalThis.fetch = original
  }
})

test('user mode sends as the operator through chat message send', async () => {
  const fake = fakeDws()
  const config = resolveConfig({
    target: 'oc_x',
    push: { mode: 'user', dws: fake.script },
    read: { mode: 'none' },
  })
  const transport = createTransport(config, logger)
  await transport.send({ title: '标题', text: '正文' })
  const argv = fake.read().split('\n').filter(Boolean)
  assert.deepEqual(argv.slice(0, 3), ['chat', 'message', 'send'])
  assert.ok(argv.includes('--content'))
  assert.ok(argv.includes('正文'))
  assert.ok(!argv.includes('--robot-code'), '本人身份发送不带 robotCode')
})

test('a decision mentions the reader through the robot', async () => {
  const fake = fakeDws()
  const config = resolveConfig({
    target: 'oc_42',
    push: { mode: 'dws', dws: fake.script, robotCode: 'r' },
    read: { mode: 'none' },
  })
  await createTransport(config, logger).send({ title: 't', text: 'x' }, { at: ['OPEN1', 'OPEN2'] })
  const argv = fake.read().split('\n').filter(Boolean)
  assert.ok(argv.includes('--at-open-dingtalk-ids'))
  assert.equal(argv[argv.indexOf('--at-open-dingtalk-ids') + 1], 'OPEN1,OPEN2')
})

test('a decision sent as the reader uses placeholders in the body', async () => {
  const fake = fakeDws()
  const config = resolveConfig({
    target: 'oc_42',
    push: { mode: 'user', dws: fake.script },
    read: { mode: 'none' },
  })
  await createTransport(config, logger).send({ title: 't', text: '正文' }, { at: ['OPEN1'] })
  const lines = fake.read().split('\n').filter(Boolean)
  // 内容里带换行，fake dws 会把它拆成多行日志：从 --content 之后拼到下一个 flag
  const start = lines.indexOf('--content') + 1
  const end = lines.findIndex((line, index) => index > start && line.startsWith('--'))
  const content = lines.slice(start, end === -1 ? undefined : end).join('\n')
  // fake dws 按行写日志，空行被过滤；占位符必须在正文里
  assert.equal(content.replace(/\n+/gu, '\n'), '正文\n<@OPEN1>')
  assert.ok(lines.includes('--at-open-dingtalk-ids'))
})

test('a completion notice carries no mention', async () => {
  const fake = fakeDws()
  const config = resolveConfig({
    target: 'oc_42',
    push: { mode: 'dws', dws: fake.script, robotCode: 'r' },
    read: { mode: 'none' },
  })
  await createTransport(config, logger).send({ title: 't', text: 'x' })
  const argv = fake.read().split('\n').filter(Boolean)
  assert.ok(!argv.includes('--at-open-dingtalk-ids'))
  assert.ok(!argv.includes('--at-user-ids'))
})
