/**
 * DingTalk transports: `dws` (operator identity for reads, bot identity for
 * writes) and a group custom robot webhook (writes only).
 */
import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Fields `dws chat message list` returns; the same set the DingTalk source of dsh-superagent reads. */
const READ_FIELDS = 'messageId,createTime,sender,senderId,senderOpenDingTalkId,sendType,text'

/** One message read back from the target conversation. */
export class ChatMessage {
  /**
   * @param {{ id: string, at: string, text: string, senderIds: string[], kind: 'user' | 'robot' | 'ai' }} input Normalized fields.
   */
  constructor({ id, at, text, senderIds, kind }) {
    this.id = id
    this.at = at
    this.text = text
    this.senderIds = senderIds
    this.kind = kind
  }
}

/**
 * Format an instant as the `YYYY-MM-DD HH:mm:ss` Shanghai wall clock that `dws --time` accepts.
 * @param {Date} instant Instant to format.
 * @returns {string} The formatted time.
 */
export function dwsTime(instant) {
  const shifted = new Date(instant.getTime() + 8 * 60 * 60 * 1000)
  return shifted.toISOString().slice(0, 19).replace('T', ' ')
}

/**
 * Read a `dws` message time, which carries a Shanghai wall clock.
 * @param {unknown} value Raw `createTime`.
 * @returns {string} An ISO-8601 instant.
 */
export function parseDwsTime(value) {
  const text = String(value).trim().replace(' ', 'T')
  const time = Date.parse(/[+-]\d{2}:?\d{2}$|Z$/.test(text) ? text : `${text}+08:00`)
  return new Date(Number.isFinite(time) ? time : Date.now()).toISOString()
}

/**
 * Build the transport for one resolved config.
 * @param {import('./config.js').ResolvedConfig} config Normalized config.
 * @param {{ debug: Function, warn: Function }} logger Plugin logger.
 * @returns {{ send: (message: { title: string, text: string }) => Promise<void>, readNew: (cursor: string) => Promise<{ messages: ChatMessage[], nextCursor: string, stale: boolean }>, describe: () => string }} Transport.
 */
export function createTransport(config, logger) {
  const { push, read, target } = config
  const targetFlag = target.kind === 'user' ? '--users' : '--conversation-id'
  /** Cached operator staff id, resolved from `dws auth status`. */
  let staffIdCache = { value: undefined, at: 0 }
  const STAFF_ID_TTL_MS = 10 * 60_000
  const readFlag = target.kind === 'user' ? '--user' : '--conversation-id'

  /**
   * Send one markdown message to the configured conversation.
   * @param {{ title: string, text: string }} message Message to send.
   * @returns {Promise<void>} Resolves when the transport accepted it.
   */
  async function send(message, options = {}) {
    const capped = { title: message.title, text: capBody(message.text, push.maxBodyChars) }
    const at = target.kind === 'group' && options.mention === true ? await mentionTargets() : []
    if (push.mode === 'webhook') return sendWebhook(capped)
    // Sending as the reader makes a mention of the reader pointless.
    if (push.mode === 'user') return sendAsUser(capped)
    // `--at-open-dingtalk-ids` is accepted but produces no mention on current dws;
    // `--at-user-ids` works and requires the `@<userId>` text in the body.
    const text = at.length === 0 ? capped.text : `${capped.text}\n\n${at.map(id => `@${id}`).join(' ')}`
    const args = ['chat', 'message', 'send-by-bot', '--robot-code', push.robotCode,
      targetFlag, target.id, '--title', capped.title.slice(0, 64), '--text', text]
    if (at.length > 0) args.push('--at-user-ids', at.join(','))
    await run(push.dws, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 })
  }

  /**
   * Resolve who to mention: the configured staff ids, else the operator's own.
   *
   * `dws auth status` reports the signed-in `user_id`, which is the staff id a
   * group mention needs; the result is cached because the call costs about two
   * seconds and the id does not change while the token lives.
   * @returns {Promise<string[]>} Staff ids to mention.
   */
  async function mentionTargets() {
    if (push.atUserIds.length > 0) return push.atUserIds
    const fresh = Date.now() - staffIdCache.at < STAFF_ID_TTL_MS
    if (fresh && staffIdCache.value !== undefined) return staffIdCache.value === '' ? [] : [staffIdCache.value]
    try {
      const { stdout } = await run(push.dws, ['auth', 'status', '--readonly', '-f', 'json'], { timeout: 6_000, maxBuffer: 1 << 20 })
      const id = String(JSON.parse(stdout)?.user_id ?? '')
      staffIdCache = { value: id, at: Date.now() }
      return id === '' ? [] : [id]
    } catch (error) {
      logger.debug?.(`decision-dingtalk: staff id unavailable: ${String(error)}`)
      staffIdCache = { value: '', at: Date.now() }
      return []
    }
  }

  /**
   * Send one markdown message as the operator's own DingTalk identity.
   *
   * No robot is involved: `dws chat message send` posts as the signed-in user,
   * which is what a deployment without any robot has to use. The same identity
   * still reads replies, so chat-side decisions keep working.
   * @param {{ title: string, text: string }} message Message to send.
   * @returns {Promise<void>} Resolves when `dws` accepted it.
   */
  async function sendAsUser(message, at = []) {
    // `dws chat message send` mentions through `<@openDingTalkId>` placeholders in
    // the content, so the ids have to be written into the body itself.
    const marks = at.map(id => `<@${id}>`).join(' ')
    const content = marks === '' ? message.text : `${message.text}\n\n${marks}`
    const args = ['chat', 'message', 'send', readFlag, target.id,
      '--title', message.title.slice(0, 64), '--content', content]
    if (at.length > 0) args.push('--at-open-dingtalk-ids', at.join(','))
    await run(push.dws, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 })
  }

  /**
   * Send one markdown message through a group custom robot, signing when configured.
   * @param {{ title: string, text: string }} message Message to send.
   * @returns {Promise<void>} Resolves when DingTalk accepted it.
   */
  async function sendWebhook(message) {
    let address = push.webhookUrl
    if (push.signingKey !== '') {
      const timestamp = Date.now()
      const signature = encodeURIComponent(createHmac('sha256', push.signingKey)
        .update(`${timestamp}\n${push.signingKey}`)
        .digest('base64'))
      address += `${address.includes('?') ? '&' : '?'}timestamp=${timestamp}&sign=${signature}`
    }
    const response = await fetch(address, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { title: message.title.slice(0, 64), text: message.text },
        ...push.atUserIds.length > 0 ? { at: { atUserIds: push.atUserIds } } : {},
      }),
      signal: AbortSignal.timeout(8_000),
    })
    const body = await response.text()
    if (!response.ok) throw new Error(`DingTalk webhook refused with HTTP ${response.status}: ${body.slice(0, 200)}`)
    if (/"errcode"\s*:\s*(?!0)\d+/.test(body)) throw new Error(webhookRefusal(body))
  }

  /**
   * Turn a webhook refusal body into something the reader can act on.
   *
   * DingTalk answers `{"errcode":…,"errmsg":…}`; the codes below are the ones a
   * misconfigured robot actually produces, and the raw text names the symptom
   * without the cause.
   * @param {string} body Response body.
   * @returns {string} One sentence naming the cause.
   */
  function webhookRefusal(body) {
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      return `DingTalk webhook refused: ${body.slice(0, 200)}`
    }
    const code = Number(parsed?.errcode)
    const raw = String(parsed?.errmsg ?? '').slice(0, 120)
    if (code === 300005) {
      return '这个 Webhook 地址里的 access_token 无效或已被重置（300005 token is not exist）。'
        + '请从「群机器人 → 你的机器人 → Webhook」重新复制完整地址（要带 access_token=），'
        + '或把发送方式改回 dws + robotCode。'
    }
    if (code === 310000) {
      return 'Webhook 签名校验失败（310000）。机器人开了「加签」时，signingKey 必须与它显示的一致；'
        + '不想加签就在机器人设置里关掉。'
    }
    if (code === 130101 || code === 130102) {
      return '发得太快被限流（130101）。每分钟最多 20 条，等一会儿再试。'
    }
    return `DingTalk webhook refused: ${code === 0 ? raw : `${code} ${raw}`}`
  }

  /**
   * Read messages newer than the cursor.
   * @param {string} cursor Exclusive Shanghai-time lower bound.
   * @returns {Promise<{ messages: ChatMessage[], nextCursor: string, stale: boolean }>} Normalized messages and the next cursor.
   */
  async function readNew(cursor) {
    if (read.mode !== 'dws') return { messages: [], nextCursor: cursor, stale: false }
    const args = ['chat', 'message', 'list', readFlag, target.id, '--direction', 'newer',
      '--limit', '50', '--fields', READ_FIELDS, '-f', 'json', '--time', cursor]
    const { stdout } = await run(read.dws, args, { timeout: 25_000, maxBuffer: 8 * 1024 * 1024 })
    const page = JSON.parse(stdout)
    const raw = Array.isArray(page?.messages) ? page.messages : []
    const messages = []
    let newest = Date.parse(parseDwsTime(cursor))
    for (const item of raw) {
      if (typeof item?.messageId !== 'string' || typeof item?.createTime !== 'string') continue
      const at = parseDwsTime(item.createTime)
      const at_ms = Date.parse(at)
      if (Number.isFinite(at_ms) && at_ms > newest) newest = at_ms
      messages.push(new ChatMessage({
        id: item.messageId,
        at,
        text: typeof item.text === 'string' ? item.text : '',
        senderIds: [item.sender, item.senderId, item.senderOpenDingTalkId]
          .filter(value => typeof value === 'string' && value !== ''),
        kind: item.sendType === 'robot' ? 'robot' : typeof item.messageAiSendFlag === 'string' ? 'ai' : 'user',
      }))
    }
    const nextCursor = Number.isFinite(newest) ? dwsTime(new Date(newest)) : cursor
    void logger
    return { messages, nextCursor, stale: page?.hasMore === true }
  }

  /**
   * Describe the active transports for the load-time diagnostic.
   * @returns {string} One line.
   */
  function describe() {
    const out = `push=${push.mode}${push.mode === 'dws' ? `(robot ${push.robotCode})` : ''}`
    return `${out} read=${read.mode} target=${target.kind}:${target.id}`
  }

  return { send, readNew, describe }
}

/**
 * Keep an outbound body under the configured ceiling, cutting at a line break.
 *
 * DingTalk rejects a body over its own limit instead of trimming it, so a long
 * completion digest is shortened here rather than at the API.
 * @param {string} text Message body.
 * @param {number} limit Maximum characters.
 * @returns {string} Body within the ceiling.
 */
export function capBody(text, limit) {
  if (typeof text !== 'string' || text.length <= limit) return text
  const marker = '\n…（超长已截断）'
  const room = Math.max(1, limit - marker.length)
  const cut = text.lastIndexOf('\n', room)
  const kept = cut > room / 2 ? text.slice(0, cut) : text.slice(0, room)
  return `${kept}${marker}`
}
