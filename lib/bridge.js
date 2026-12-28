/**
 * The decision bridge.
 *
 * Two Cordis waterfalls — `approval/request` and `user-questions/request` —
 * carry every decision a Session is waiting on, whoever asked. The bridge
 * forwards each eligible one to DingTalk and settles it from the first answer:
 * the workstation (the ordinary chain, reached through `next()`) or the chat.
 *
 * The bridge registers before the ordinary chain (`prepend`), so the
 * workstation's own answerer stays reachable inside `next()` and a chat reply
 * can still win the race.
 */
import {
  describeAnswer, extractToken, newToken, parseAnswer, parseVerdict, renderAck, renderApproval,
  renderQuestion, renderStale, renderTextAsk, sessionLabel, stripMentions, localized,
} from './format.js'
import { assistantText, looksLikeAsk } from './text-ask.js'
import { inQuietHours } from './config.js'
import { dwsTime } from './transport.js'
import { toDingTalk } from './dingtalk-md.js'

/** A settled token stops answering notices after this window, so a chatty channel cannot flood. */
const STALE_NOTICE_WINDOW_MS = 60_000

/** One allowlist warning per window is enough to notice a wrong id. */
const ALLOWLIST_NOISE_WINDOW_MS = 30_000

/**
 * Create the bridge and install both waterfall listeners.
 * @param {object} input Wiring for one plugin load.
 * @param {any} input.ctx Plugin context.
 * @param {import('./config.js').ResolvedConfig} input.config Normalized config.
 * @param {{ send: Function, readNew: Function }} input.transport DingTalk transport.
 * @param {{ warn: Function, error: Function, debug: Function, info: Function }} input.logger Plugin logger.
 * @param {() => Date} [input.now] Clock, injectable for tests.
 * @returns {{ dispose: () => void, pending: () => number }} Bridge controls.
 */
export function createBridge({ ctx, config, transport, logger, now = () => new Date(), unreadGraceMs = 2_500, trace = () => {} }) {
  /** @type {Map<string, any>} */
  const pending = new Map()
  /** @type {Map<string, number>} */
  const staleNotified = new Map()
  /**
   * Services arrive through the plugin's inject scopes: `ctx.get` does not
   * resolve them in the Cordis version this ships against.
   */
  let sessionQuery
  /** Host session catalog, used to classify Sessions the reading stream reports. */
  let sessionCatalog
  let cursor = dwsTime(now())
  let timer
  let disposed = false
  let reading = false
  let sendFailures = 0
  let allowlistNoise = 0

  /**
   * Identity of the Session a request belongs to.
   * @param {any} agent The agent that asked.
   * @returns {string} Session id, or an empty string when unknown.
   */
  function sessionOf(agent) {
    return String(agent?.session?.id ?? agent?.id ?? '')
  }

  /**
   * Fold the Session's current title, tolerating a missing title service.
   * @param {any} agent The agent that asked.
   * @returns {Promise<string>} A short label for the message.
   */
  async function labelOf(agent) {
    return (await describeSession(sessionOf(agent), agent?.session?.header)).label
  }

  /**
   * Everything the chat needs to recognize a Session: its label, its working
   * directory, whether it is a subagent child and which Session it belongs to.
   *
   * The local catalog only holds top-level Sessions, so a subagent child has no
   * header there. The session-query snapshot knows the header, the
   * `subagent/descriptor` label and the parent id, which is what makes a failed
   * child attributable to the conversation that started it.
   * @param {string} sessionId Session identity.
   * @param {any} known Header already at hand, when any.
   * @returns {Promise<{ label: string, cwd?: string, subagent: boolean, parent?: { id: string, label: string }, agentLabel?: string }>} Presentation facts.
   */
  async function describeSession(sessionId, known) {
    const cached = describeCache.get(sessionId)
    if (cached !== undefined && now().getTime() - cached.at < DESCRIBE_TTL_MS) return cached.value
    let header = known !== undefined && known !== null && Object.keys(known).length > 0 ? known : sessionById(sessionId)?.header
    let parentId = typeof header?.parentSession === 'string' ? header.parentSession : undefined
    let agentLabel
    let agentTitle
    if (sessionQuery !== undefined) {
      if (typeof sessionQuery.readSession === 'function') {
        try {
          const snapshot = await sessionQuery.readSession(sessionId)
          const own = snapshot?.session
          if (header === undefined && own !== undefined) header = own
          if (parentId === undefined && typeof own?.parentSession === 'string') parentId = own.parentSession
          const descriptor = (snapshot?.events ?? []).find(event => event?.type === 'subagent/descriptor')
          if (typeof descriptor?.data?.label === 'string' && descriptor.data.label !== '') agentLabel = descriptor.data.label
        } catch (error) {
          logger.debug?.(`decision-dingtalk: snapshot read failed for ${sessionId}: ${String(error)}`)
        }
      }
      if (typeof sessionQuery.readTitle === 'function') {
        try {
          const snapshot = await sessionQuery.readTitle(sessionId)
          if (typeof snapshot?.title === 'string' && snapshot.title.trim() !== '') agentTitle = snapshot.title
        } catch (error) {
          logger.debug?.(`decision-dingtalk: title read failed for ${sessionId}: ${String(error)}`)
        }
      }
    }
    const cwd = typeof header?.cwd === 'string' ? header.cwd : undefined
    const place = cwd !== undefined && cwd !== '' ? cwd.split('/').filter(Boolean).at(-1) : undefined
    // A subagent's task label is the name the reader recognizes; its auto title
    // mirrors the delegated prompt and is usually longer and less specific.
    const label = sessionLabel(agentLabel ?? agentTitle ?? place, sessionId)
    let parent
    if (typeof parentId === 'string' && parentId !== '') {
      let parentTitle
      if (typeof sessionQuery?.readTitle === 'function') {
        try {
          const snapshot = await sessionQuery.readTitle(parentId)
          if (typeof snapshot?.title === 'string' && snapshot.title.trim() !== '') parentTitle = snapshot.title
        } catch (error) {
          logger.debug?.(`decision-dingtalk: parent title read failed for ${parentId}: ${String(error)}`)
        }
      }
      parent = { id: parentId, label: sessionLabel(parentTitle, parentId) }
    }
    const value = {
      label,
      cwd,
      subagent: isSubagentHeader(header),
      parent,
      agentLabel,
    }
    describeCache.set(sessionId, { at: now().getTime(), value })
    return value
  }

  /**
   * Whether a card should mention the reader.
   *
   * The transport decides the id: the operator's own staff id suits a robot send,
   * while a card sent as the reader needs nothing.
   * @returns {boolean} True when a mention belongs on this card.
   */
  function shouldMention() {
    if (config.behavior.atOnDecision !== true) return false
    return config.target.kind === 'group'
  }

  /**
   * Install the Host session catalog, used to classify Sessions the reading stream reports.
   * @param {any} catalog Host `sessions` service.
   * @returns {void}
   */
  function attachSessionCatalog(catalog) {
    sessionCatalog = catalog
    trace(`catalog attached: ${typeof catalog?.get === 'function'}`)
  }

  /**
   * Install the Host title service.
   * @param {any} query Host `sessionQuery` service.
   * @returns {void}
   */
  function attachSessionQuery(query) {
    sessionQuery = query
    trace(`sessionQuery attached: ${typeof query?.readTitle === 'function'}`)
  }

  /**
   * Read one Session from the catalog, tolerating a missing service.
   * @param {string} sessionId Session identity.
   * @returns {any} The Session, or undefined.
   */
  function sessionById(sessionId) {
    for (const source of [sessionCatalog, (() => { try { return ctx.get?.('sessions') } catch { return undefined } })()]) {
      if (typeof source?.get !== 'function') continue
      try {
        const session = source.get(sessionId)
        if (session !== undefined) return session
      } catch {
        // A catalog that cannot answer behaves like a missing one.
      }
    }
    return undefined
  }

  /**
   * Whether a header marks a Session as a subagent child.
   *
   * `origin` is the durable product classification; `delegationDepth` is the
   * fallback for a header that predates it.
   * @param {any} header Session header.
   * @returns {boolean} True for a subagent child.
   */
  function isSubagentHeader(header) {
    if (header?.origin === 'subagent') return true
    return typeof header?.delegationDepth === 'number' && header.delegationDepth > 0
  }

  /**
   * Whether this request belongs in DingTalk at all.
   * @param {any} agent The agent that asked.
   * @returns {boolean} True when the request may be forwarded.
   */
  function eligible(agent, { failure = false } = {}) {
    if (disposed) return false
    // A failed turn needs a human: the completion filters (subagent, id prefixes,
    // unknown Session, one-notice-per-episode) exist to cut steady noise, not to
    // hide a run that stopped with an error. A subagent failure is reported with
    // the parent conversation it belongs to.
    if (!failure) {
      if (!config.behavior.includeSubagents && isSubagentHeader(agent?.session?.header)) return false
      const id = String(agent?.session?.id ?? '')
      if (config.behavior.ignoreSessionIdPrefixes.some(prefix => prefix !== '' && id.startsWith(prefix))) return false
    }
    if (inQuietHours(config.behavior.quietHours, now())) return false
    return pending.size < config.behavior.maxPending
  }

  /**
   * Register one pending request and start its expiry timer.
   * @param {'approval' | 'question'} kind Request family.
   * @param {any} request The waterfall request.
   * @param {any} agent The agent that asked.
   * @returns {any} The entry other helpers settle or drop.
   */
  function register(kind, request, agent, minutesOverride) {
    const token = newToken({ approval: 'a', question: 'q', text: 't' }[kind] ?? 'q', new Set(pending.keys()))
    const deferred = Promise.withResolvers()
    const entry = {
      token,
      kind,
      request,
      agent,
      sessionId: sessionOf(agent),
      delivered: false,
      promise: deferred.promise,
      resolve: deferred.resolve,
    }
    pending.set(token, entry)
    const minutes = minutesOverride ?? config.behavior.expireMinutes
    if (minutes > 0) {
      entry.timer = setTimeout(() => {
        if (pending.get(token) !== entry) return
        forget(entry)
        entry.resolve({ type: 'chat', value: { expired: true } })
        void say(`\`#${token}\` 已过期，请在 DSH 工作台处理。`, '决策已过期')
      }, minutes * 60_000)
      entry.timer.unref?.()
    }
    return entry
  }

  /**
   * Remove an entry from the table and stop its timer.
   * @param {any} entry The entry to forget.
   * @returns {void}
   */
  function forget(entry) {
    pending.delete(entry.token)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
  }

  /**
   * End the chat attempt for one entry so a later reply reads as stale.
   * @param {any} entry The entry to drop.
   * @param {string} reason Why the chat path is over.
   * @returns {void}
   */
  function drop(entry, reason) {
    if (pending.get(entry.token) !== entry) return
    forget(entry)
    entry.resolve({ type: 'chat', value: { dropped: true, reason } })
  }

  /**
   * Send one message, reporting rather than throwing: the decision path must not depend on delivery.
   * @param {string} text Markdown body.
   * @param {string} title Message title.
   * @returns {Promise<boolean>} Whether DingTalk accepted it.
   */
  async function say(text, title, mention = false) {
    try {
      await transport.send({ title, text }, { mention })
      sendFailures = 0
      return true
    } catch (error) {
      sendFailures += 1
      logger.warn(`decision-dingtalk: send failed (${sendFailures} in a row): ${String(error)}`)
      return false
    }
  }

  /**
   * Race the workstation chain against the chat for one approval.
   * @param {any} entry The pending entry.
   * @param {Promise<string>} gui The workstation chain.
   * @param {AbortSignal | undefined} signal The request's cancellation lifetime.
   * @returns {Promise<string>} The closed approval outcome.
   */
  async function decideApproval(entry, gui, signal) {
    const guiOutcome = gui.then(value => ({ type: 'gui', value }), error => ({ type: 'guiError', error }))
    let first = await Promise.race([entry.promise, guiOutcome, aborted(signal)])
    if (first.type === 'chat' && first.value?.expired === true) {
      // Expiry ends only the chat attempt; the workstation keeps the request.
      first = await Promise.race([guiOutcome, aborted(signal)])
    }
    if (first.type === 'gui') {
      drop(entry, 'answered in the workstation')
      return first.value
    }
    if (first.type === 'abort') {
      drop(entry, 'request cancelled')
      return 'cancelled'
    }
    if (first.type === 'chat') {
      if (first.value?.ok === true) return first.value.outcome
      return 'cancelled'
    }
    // The workstation cannot answer right now (no page open, or its channel failed).
    // The chat card may still be on its way: let that delivery attempt finish before
    // deciding the request was never shown to anyone.
    if (entry.notify !== undefined) await entry.notify
    if (!entry.delivered) {
      drop(entry, 'not delivered to the chat')
      throw first.error
    }
    const second = await Promise.race([entry.promise, aborted(signal)])
    if (second.type === 'chat' && second.value?.ok === true) return second.value.outcome
    if (second.type === 'chat' && second.value?.expired === true) {
      const settled = await Promise.race([guiOutcome, aborted(signal)])
      return settled.type === 'gui' ? settled.value : 'cancelled'
    }
    drop(entry, 'request cancelled')
    return 'cancelled'
  }

  /**
   * Race the workstation chain against the chat for one question.
   * @param {any} entry The pending entry.
   * @param {Promise<any>} gui The workstation chain.
   * @param {AbortSignal | undefined} signal The request's cancellation lifetime.
   * @returns {Promise<any>} The answer batch.
   */
  async function decideQuestion(entry, gui, signal) {
    const guiOutcome = gui.then(value => ({ type: 'gui', value }), error => ({ type: 'guiError', error }))
    let first = await Promise.race([entry.promise, guiOutcome, aborted(signal)])
    if (first.type === 'chat' && first.value?.expired === true) {
      first = await Promise.race([guiOutcome, aborted(signal)])
    }
    if (first.type === 'gui') {
      drop(entry, 'answered in the workstation')
      return first.value
    }
    if (first.type === 'abort') {
      drop(entry, 'request cancelled')
      throw abortError(signal)
    }
    if (first.type === 'chat') {
      if (first.value?.ok === true) return first.value.answer
      throw abortError(signal)
    }
    if (!entry.delivered) {
      drop(entry, 'not delivered to the chat')
      throw first.error
    }
    const second = await Promise.race([entry.promise, aborted(signal)])
    if (second.type === 'chat' && second.value?.ok === true) return second.value.answer
    if (second.type === 'chat' && second.value?.expired === true) {
      const settled = await Promise.race([guiOutcome, aborted(signal)])
      if (settled.type === 'gui') return settled.value
    }
    drop(entry, 'request cancelled')
    throw abortError(signal)
  }

  /**
   * Forward one approval request.
   * @param {any} entry The pending entry.
   * @returns {Promise<void>} Resolves once delivery was attempted.
   */
  async function notifyApproval(entry) {
    const label = await labelOf(entry.agent)
    const message = renderApproval({
      token: entry.token,
      label,
      toolName: String(entry.request.toolName ?? 'tool'),
      reason: localized(entry.request.displayReason) ?? entry.request.reason,
    })
    entry.delivered = await say(message.text, message.title, shouldMention())
  }

  /**
   * Forward one question request.
   * @param {any} entry The pending entry.
   * @returns {Promise<void>} Resolves once delivery was attempted.
   */
  async function notifyQuestion(entry) {
    const label = await labelOf(entry.agent)
    const message = renderQuestion({ token: entry.token, label, questions: entry.request.questions ?? [] })
    entry.delivered = await say(message.text, message.title, shouldMention())
  }

  /**
   * Turn one reply into a settled request.
   * @param {any} message One normalized chat message.
   * @returns {Promise<void>} Resolves after any acknowledgement was attempted.
   */
  async function ingest(message) {
    if (message.kind !== 'user') return
    // In `user` send mode our own cards come back through the same identity.
    if (isOwnCard(message.text)) return
    const allowed = config.read.allowSenders
    if (allowed.length > 0 && !message.senderIds.some(id => allowed.includes(id))) {
      // Silent would hide a misconfigured allowlist; name the ids this message actually carries.
      const now_ = now().getTime()
      if (now_ - allowlistNoise > ALLOWLIST_NOISE_WINDOW_MS) {
        allowlistNoise = now_
        logger.warn(`decision-dingtalk: ignored a message from ${JSON.stringify(message.senderIds)}; `
          + `read.allowSenders=${JSON.stringify(allowed)}`)
      }
      return
    }
    const text = stripMentions(message.text)
    if (text === '') return
    const { token, rest } = extractToken(text)
    let entry = token === undefined ? undefined : pending.get(token)
    if (token !== undefined && entry === undefined) {
      const last = staleNotified.get(token) ?? 0
      if (now().getTime() - last > STALE_NOTICE_WINDOW_MS) {
        staleNotified.set(token, now().getTime())
        const notice = renderStale(token)
        void say(notice.text, notice.title)
      }
      return
    }
    if (token === undefined) {
      if (config.behavior.requireToken || pending.size !== 1) {
        const open = [...pending.values()]
        if (open.length > 0) {
          void say(open.length === 1
            ? `这条不是答复：还在等你的那张卡是 \`#${open[0].token}\`。回一句时带上它，或把上面的卡回掉。`
            : `这条不是答复：现在有 ${open.length} 张卡在等你（${open.map(item => `#${item.token}`).join(' ')}）。`,
          '没有对上任何待决策')
        }
        return
      }
      entry = [...pending.values()][0]
    }
    if (entry.kind === 'text') {
      const reply = rest.trim()
      if (reply === '') {
        void say(`\`#${entry.token}\` 请把答复写在 token 后面。`, '回复格式未识别')
        return
      }
      forget(entry)
      entry.resolve({ type: 'chat', value: { ok: true } })
      const sent = await sendToSession(entry, reply)
      const ack = sent.ok
        ? renderAck({ token: entry.token, verdict: '已发进会话' })
        : { title: '没能送达', text: `\`#${entry.token}\` ${sent.reason ?? '未知原因'}` }
      void say(ack.text, ack.title)
      return
    }
    if (entry.kind === 'approval') {
      const verdict = parseVerdict(rest)
      if (verdict === undefined) {
        void say(`\`#${entry.token}\` 请回复「批准」或「拒绝」。`, '回复格式未识别')
        return
      }
      forget(entry)
      entry.resolve({ type: 'chat', value: { ok: true, outcome: verdict } })
      const ack = renderAck({ token: entry.token, verdict: verdict === 'allowed-once' ? '已批准' : '已拒绝' })
      void say(ack.text, ack.title)
      return
    }
    const parsed = parseAnswer(rest, entry.request.questions ?? [])
    if (parsed.error !== undefined) {
      void say(`\`#${entry.token}\` ${parsed.error}`, '回复格式未识别')
      return
    }
    forget(entry)
    entry.resolve({ type: 'chat', value: { ok: true, answer: parsed.answer } })
    const ack = renderAck({ token: entry.token, verdict: describeAnswer(parsed.answer) })
    void say(ack.text, ack.title)
  }

  /**
   * Read one page of chat messages and feed them to the bridge.
   * @returns {Promise<void>} Resolves after the page was handled.
   */
  async function poll() {
    if (reading || disposed) return
    reading = true
    try {
      const page = await transport.readNew(cursor)
      cursor = page.nextCursor ?? cursor
      for (const message of page.messages) await ingest(message)
    } catch (error) {
      logger.debug?.(`decision-dingtalk: read failed: ${String(error)}`)
    } finally {
      reading = false
      schedule()
    }
  }

  /**
   * Queue the next poll.
   * @returns {void}
   */
  function schedule() {
    if (disposed || config.read.mode !== 'dws') return
    timer = setTimeout(() => { void poll() }, config.read.pollSeconds * 1000)
    timer.unref?.()
  }

  /** Last assistant prose per Session, so a turn can be judged the moment it ends. */
  const lastAssistant = new Map()
  /** Message seqs already forwarded, so one question is never pushed twice. */
  const forwarded = new Set()
  /** When each Session's current turn started, for the completion card's duration. */
  const turnStarted = new Map()
  /** Turns already announced by a decision card, so the completion card does not repeat them. */
  const askedTurns = new Set()

  /**
   * Whether any decision is already pending for one Session.
   * @param {string} sessionId Session identity.
   * @returns {boolean} True when the chat already holds a card for it.
   */
  function waitingOn(sessionId) {
    for (const entry of pending.values()) if (entry.sessionId === sessionId) return true
    return false
  }

  /**
   * Deliver one chat reply into its Session as an ordinary user message.
   * @param {any} entry The text decision.
   * @param {string} text The reader's answer.
   * @returns {Promise<{ ok: boolean, reason?: string }>} Whether the Session accepted it.
   */
  async function sendToSession(entry, text) {
    const controller = ctx.get?.('sessionController')
    if (controller === undefined || typeof controller.prompt !== 'function') {
      return { ok: false, reason: '宿主没有 sessionController，无法把答复写回会话' }
    }
    try {
      await controller.prompt({
        requestId: globalThis.crypto.randomUUID(),
        sessionId: entry.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, AbortSignal.timeout(15_000))
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: `会话拒绝了这条消息：${String(error)}` }
    }
  }

  /**
   * Forward one decision that was asked in prose.
   * @param {any} entry The pending text decision.
   * @returns {Promise<void>} Resolves once delivery was attempted.
   */
  async function notifyText(entry) {
    const label = await labelOf(entry.agent)
    const cwd = entry.agent?.session?.header?.cwd
    const message = renderTextAsk({
      token: entry.token,
      label,
      summary: toDingTalk(entry.request.summary),
      context: toDingTalk(entry.request.context ?? ''),
      where: typeof cwd === 'string' ? cwd : undefined,
    })
    entry.delivered = await say(message.text, message.title, shouldMention())
  }

  /**
   * Tell the chat that a turn finished, because nothing is waiting on the answer.
   * @param {any} session The Session whose turn ended.
   * @param {any} event The `turn/end` event.
   * @returns {Promise<void>} Resolves once delivery was attempted.
   */
  async function announceCompletion(session, event) {
    if (config.behavior.completionNotify !== true) return
    // The unread mode decides from Host reading state instead: a turn you are
    // watching must not produce a card. Without that service the timed notice
    // stays in charge, so the switch never silently disables notifications.
    if (config.behavior.completionOnlyUnread === true && readingAbort !== undefined) return
    const kind = event.data?.reason?.kind
    const failure = kind === 'error'
    const ceiling = kind === 'max-tokens'
    if (!failure && !ceiling && kind !== 'completed') return
    const agent = { session }
    trace(`completion ${session?.id} origin=${session?.header?.origin ?? '-'} depth=${session?.header?.delegationDepth ?? '-'} eligible=${eligible(agent)}`)
    if (!eligible(agent)) return
    if (askedTurns.has(`${session.id}:${event.data?.turn}`)) return

    const startedAt = turnStarted.get(session.id)
    const elapsed = typeof startedAt === 'number' ? Math.max(0, (event.time ?? now().getTime()) - startedAt) : undefined
    if (elapsed !== undefined && elapsed < config.behavior.completionMinSeconds * 1000) return

    const last = lastAssistant.get(session.id)
    const described = await describeSession(session.id, session.header)
    const label = described.label
    const card = completionCard({
      label,
      cwd: described.cwd,
      elapsed,
      failure,
      ceiling,
      body: last?.text,
      error: event.data?.reason?.error?.message,
      code: event.data?.reason?.error?.code,
      parent: described.parent,
      agentLabel: described.agentLabel,
    })
    const mention = failure ? shouldMention() : false
    const sent = await say(card.text, card.title, mention)
    trace(`sent completion ${session?.id} ok=${sent} failed=${failure} mention=${mention}`)
  }

  /**
   * Render one completion notice, with distinct wording for a failure.
   *
   * A finished turn reports what it produced; a failed one reports what stopped
   * it and points at the session instead of pasting the tail.
   * @param {{ label: string, cwd?: string, elapsed?: number, failure: boolean, ceiling: boolean, body?: string, error?: string }} facts Message facts.
   * @returns {{ text: string, title: string }} Message body and title.
   */
  /**
   * Suggest the next move for a failed turn.
   * @param {string | undefined} code Provider or harness error code.
   * @returns {string} One sentence the reader can act on.
   */
  function failureHint(code) {
    switch (code) {
      case 'PI_AI_ERROR': return '在会话里点「继续」重试；反复超时就换模型，或让它少输出一点再跑。'
      case 'CONTEXT_OVERFLOW': return '上下文超了：先让它压缩/总结，再继续。'
      case 'RATE_LIMIT': return '被限流了：等一两分钟再「继续」。'
      default: return '在会话里点「继续」重试；同一处反复失败就把这段错误发给我。'
    }
  }

  function completionCard(facts) {
    const { label, cwd, elapsed, failure, ceiling, parent, agentLabel } = facts
    const head = failure ? '❌ 跑挂了' : ceiling ? '⚠️ 达到上限' : '✅ 跑完了'
    const title = `${failure ? '跑挂了' : ceiling ? '到上限' : '跑完了'} · ${label}`.slice(0, 64)
    const lines = [`### ${head} · ${label}`]
    if (typeof agentLabel === 'string' && agentLabel !== '' && agentLabel !== label) lines.push(`子代理任务：${agentLabel}`)
    if (parent !== undefined) lines.push(`父会话：${parent.label}（${parent.id.slice(0, 12)}）`)
    if (typeof cwd === 'string' && cwd !== '') lines.push(`工作目录：${cwd}`)
    if (elapsed !== undefined) lines.push(`本轮耗时：${formatElapsed(elapsed)}`)
    if (failure) {
      lines.push('', `**停在这里**：${String(facts.error ?? '未提供详情').slice(0, 300)}`)
      if (typeof facts.code === 'string' && facts.code !== '') lines.push(`错误码：\`${facts.code}\``)
      lines.push('', `**下一步**：${failureHint(facts.code)}`)
      lines.push('', '_这条不需要回复；打开会话点「继续」可以接着跑。_')
      return { text: lines.join('\n'), title }
    }
    if (ceiling) {
      lines.push('', `**原因**：输出达到模型上限，回答被截断。`)
      lines.push('', '_这条不需要回复；打开会话按「继续」可接着跑。_')
      return { text: lines.join('\n'), title }
    }
    const body = typeof facts.body === 'string' ? facts.body.trim() : ''
    if (body !== '') lines.push('', shortenCard(toDingTalk(body), config.behavior.completionTailChars))
    lines.push('', '_这条不需要回复；打开会话可以看全文。_')
    return { text: lines.join('\n'), title }
  }

  /** Latest reading record per Session, and pending debounced notifications. */
  const readingRecords = new Map()
  /** Last turn's failure text and code per Session, for the unread failure card. */
  const readingErrors = new Map()
  const readingCodes = new Map()
  /** Last notice sent per Session, so one unread episode produces one card. */
  const noticedAt = new Map()
  /** Per-Session presentation facts (label, parent, cwd); cached because a snapshot read is heavy. */
  const describeCache = new Map()
  const DESCRIBE_TTL_MS = 5 * 60_000
  const readingTimers = new Map()
  let readingAbort

  /**
   * Follow Host reading state and notify only when a completion becomes unread.
   *
   * This mirrors the session row's green dot: a turn that ended while the reader
   * was not looking. A debounce re-checks the record first, because a visible,
   * focused view acknowledges the completion immediately and must stay silent.
   * @param {any} status Host `sessionStatus` service.
   * @returns {void}
   */
  function attachReadingState(status) {
    if (config.behavior.completionNotify !== true) return
    if (typeof status?.follow !== 'function') return
    readingAbort?.abort()
    const abort = new AbortController()
    readingAbort = abort
    void (async () => {
      try {
        for await (const frame of status.follow(abort.signal)) {
          if (abort.signal.aborted) break
          if (frame?.type === 'baseline') {
            for (const item of frame.items ?? []) readingRecords.set(item.sessionId, item)
            continue
          }
          if (frame?.type !== 'changed') continue
          const state = frame.state
          const previous = readingRecords.get(state.sessionId)
          readingRecords.set(state.sessionId, state)
          const raised = previous === undefined ? state.completedTurn > 0 : state.completedTurn > previous.completedTurn
          if (!raised) continue
          if (!isUnread(state)) continue
          scheduleUnreadNotice(state.sessionId)
        }
      } catch (error) {
        if (!abort.signal.aborted) logger.warn(`decision-dingtalk: reading state stopped: ${String(error)}`)
      }
    })()
  }

  /**
   * Whether a reading record is unread, using the row's own rule without the view check.
   * @param {any} state Reading record.
   * @returns {boolean} True when the completion is still unread.
   */
  function isUnread(state) {
    return state.manualUnread === true || state.completedTurn > state.readTurn
  }

  /**
   * Send one unread-completion notice after the grace period, unless it was read meanwhile.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  function scheduleUnreadNotice(sessionId) {
    const last = noticedAt.get(sessionId)
    const state = readingRecords.get(sessionId)
    // Still unread since the last card: this turn is more of the same episode.
    // A failure is never "more of the same" — it always gets its own card.
    if (state?.failed !== true && last !== undefined && state !== undefined && state.readTurn <= last.readTurn) {
      trace(`skip ${sessionId}: previous notice still unread`)
      return
    }
    clearTimeout(readingTimers.get(sessionId))
    const timer = setTimeout(() => {
      readingTimers.delete(sessionId)
      const state = readingRecords.get(sessionId)
      if (state === undefined || !isUnread(state)) return
      void noticeUnread(state)
    }, unreadGraceMs)
    timer.unref?.()
    readingTimers.set(sessionId, timer)
  }

  /**
   * Deliver one unread-completion notice.
   * @param {any} state Reading record that stayed unread.
   * @returns {Promise<void>} Resolves once delivery was attempted.
   */
  async function noticeUnread(state) {
    const session = sessionById(state.sessionId)
    const agent = { session: { id: state.sessionId, header: session?.header ?? {} } }
    trace(`notice ${state.sessionId} origin=${agent.session.header?.origin ?? '-'} depth=${agent.session.header?.delegationDepth ?? '-'} includeSubagents=${config.behavior.includeSubagents} eligible=${eligible(agent)} headerKeys=${Object.keys(agent.session.header ?? {}).join(',') || '(empty)'}`)
    const failed = state.failed === true
    if (!failed && (agent.session.header === undefined || Object.keys(agent.session.header).length === 0)) {
      // An unresolved Session cannot be classified: stay quiet rather than guess.
      trace(`skip ${state.sessionId}: session header unavailable`)
      return
    }
    if (!eligible(agent, { failure: failed })) return
    const described = await describeSession(state.sessionId, session?.header)
    const label = described.label
    const last = lastAssistant.get(state.sessionId)
    const startedAt = turnStarted.get(state.sessionId)
    const elapsed = typeof startedAt === 'number' ? Math.max(0, now().getTime() - startedAt) : undefined
    const card = completionCard({
      label,
      cwd: described.cwd,
      elapsed,
      failure: state.failed === true,
      ceiling: false,
      body: last?.text,
      error: readingErrors.get(state.sessionId),
      code: readingCodes.get(state.sessionId),
      parent: described.parent,
      agentLabel: described.agentLabel,
    })
    noticedAt.set(state.sessionId, { completedTurn: state.completedTurn, readTurn: state.readTurn })
    const mention = state.failed === true ? shouldMention() : false
    const sent = await say(card.text, card.title, mention)
    trace(`sent unread ${state.sessionId} ok=${sent} failed=${state.failed === true} mention=${mention}`)
  }

  /**
   * Watch committed Session events for prose decisions.
   * @param {any} session The Session that committed the event.
   * @param {any} event The committed event.
   * @returns {void}
   */
  function onSessionEvent(session, event) {
    if (event.type === 'turn/start') {
      turnStarted.set(session.id, event.time ?? now().getTime())
      return
    }
    if (event.type === 'assistant/message') {
      lastAssistant.set(session.id, { seq: event.seq, text: assistantText(event.data?.message) })
      return
    }
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (kind !== 'user' && kind !== 'user-question-reply') return
      for (const entry of [...pending.values()]) {
        if (entry.kind === 'text' && entry.sessionId === session.id) drop(entry, 'answered in the workstation')
      }
      return
    }
    if (event.type !== 'turn/end') return
    // Remember why a turn stopped, so the unread failure card can say it.
    if (event.data?.reason?.kind === 'error') {
      readingErrors.set(session.id, event.data.reason.error?.message)
      readingCodes.set(session.id, event.data.reason.error?.code)
    } else {
      readingErrors.delete(session.id)
      readingCodes.delete(session.id)
    }
    // Ask first: a card that waits for an answer already tells the reader the turn ended,
    // so the completion notice must be able to see it.
    if (config.behavior.textQuestions === true) forwardProseAsk(session, event)
    void announceCompletion(session, event)
  }

  /**
   * Whether a message is a card this plugin sent (so it is not read as an answer).
   * @param {string} text Message text.
   * @returns {boolean} True for one of our own cards.
   */
  function isOwnCard(text) {
    const head = typeof text === 'string' ? text.trimStart() : ''
    if (!head.startsWith('### ')) return false
    return /^###\s+(?:✅|❌|⚠️|💬|❓)/u.test(head)
  }

  /**
   * Forward the closing prose question of one finished turn, when there is one.
   * @param {any} session The Session whose turn ended.
   * @param {any} event The `turn/end` event.
   * @returns {void}
   */
  function forwardProseAsk(session, event) {
    const last = lastAssistant.get(session.id)
    if (last === undefined || forwarded.has(`${session.id}:${last.seq}`)) return
    const agent = { session }
    if (!eligible(agent) || waitingOn(session.id)) return
    const verdict = looksLikeAsk(last.text)
    if (!verdict.ask) return

    forwarded.add(`${session.id}:${last.seq}`)
    askedTurns.add(`${session.id}:${event.data?.turn}`)
    const entry = register('text', {
      summary: verdict.summary, context: verdict.context, reason: verdict.reason, seq: last.seq,
    }, agent, config.behavior.textQuestionMinutes)
    void notifyText(entry)
  }

  /**
   * Handle one approval request.
   * @param {any} request The approval request.
   * @param {() => Promise<any>} next The ordinary chain.
   * @returns {Promise<any>} The outcome this chain returns.
   */
  function onApproval(request, next) {
    const agent = request.agent
    if (!eligible(agent)) return next()
    const gui = next()
    const entry = register('approval', request, agent)
    entry.notify = notifyApproval(entry)
    if (!config.behavior.answerInChat) {
      forget(entry)
      entry.resolve({ type: 'chat', value: { dropped: true, reason: 'notify only' } })
      return gui
    }
    return decideApproval(entry, gui, request.signal)
  }

  /**
   * Handle one question request.
   * @param {any} request The questions request.
   * @param {() => Promise<any>} next The ordinary chain.
   * @returns {Promise<any>} The answer this chain returns.
   */
  function onQuestion(request, next) {
    const agent = request.agent
    if (!eligible(agent)) return next()
    const gui = next()
    const entry = register('question', request, agent)
    entry.notify = notifyQuestion(entry)
    if (!config.behavior.answerInChat) {
      forget(entry)
      entry.resolve({ type: 'chat', value: { dropped: true, reason: 'notify only' } })
      return gui
    }
    return decideQuestion(entry, gui, request.signal)
  }

  // `global` keeps both listeners on every Agent scope; `prepend` puts the
  // bridge ahead of the workstation's forwarded-event forwarder.
  ctx.on('approval/request', onApproval, { prepend: true, global: true })
  ctx.on('user-questions/request', onQuestion, { prepend: true, global: true })
  ctx.on('session/event', onSessionEvent, { global: true })
  if (config.read.mode === 'dws') {
    timer = setTimeout(() => { void poll() }, 2_000)
    timer.unref?.()
  }

  return {
    attachSessionCatalog,
    attachSessionQuery,
    attachReadingState,
    /** Number of requests still waiting on the chat, for diagnostics and tests. */
    pending: () => pending.size,
    /** Handle one chat message; the poller calls this for every line it reads. */
    feed: message => ingest(message),
    /** Send one card now, so the settings page can prove the channel end to end. */
    sendTest: async (text) => {
      try {
        await transport.send({ title: '决策通道自检', text })
        return { ok: true }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    },
    /** Release listeners, timers, and unanswered entries. */
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      for (const entry of [...pending.values()]) {
        forget(entry)
        entry.resolve({ type: 'chat', value: { dropped: true, reason: 'plugin unloaded' } })
      }
      staleNotified.clear()
    },
  }
}

/** How a duration reads in one chat line. */
function formatElapsed(ms) {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

/** Keep the tail of a reply, cutting at a paragraph boundary when one is near. */
function shortenCard(text, limit) {
  const tail = shorten(text, limit)
  const cut = tail.indexOf('\n\n')
  // A paragraph break in the first third means the cut landed mid-thought.
  return cut > 0 && cut < tail.length / 3 ? tail.slice(cut + 2) : tail
}

/** Keep the tail of a reply, which usually carries the conclusion. */
function shorten(text, limit) {
  const clean = text.replace(/\n{3,}/gu, '\n\n')
  return clean.length > limit ? `…${clean.slice(-limit)}` : clean
}

/**
 * Resolve when the request's cancellation lifetime ends.
 * @param {AbortSignal | undefined} signal The request signal.
 * @returns {Promise<{ type: 'abort' }>} Resolves on abort, never otherwise.
 */
function aborted(signal) {
  return new Promise((resolve) => {
    if (signal === undefined) return
    if (signal.aborted) {
      resolve({ type: 'abort' })
      return
    }
    signal.addEventListener('abort', () => resolve({ type: 'abort' }), { once: true })
  })
}

/**
 * Read the rejection a cancelled question should raise.
 * @param {AbortSignal | undefined} signal The request signal.
 * @returns {Error} The abort reason, or a stand-in.
 */
function abortError(signal) {
  const reason = signal?.reason
  return reason instanceof Error ? reason : new Error('决策桥：请求在答复前被取消')
}