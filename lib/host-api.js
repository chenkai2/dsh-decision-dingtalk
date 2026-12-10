/**
 * Host routes behind the settings section.
 *
 * Registered on the Host Connection service (`connection.fetch.register`) so
 * every request passes DSH's own admission — cookie, Host and Origin checks —
 * instead of a bare `webServer.register` that would skip them.
 *
 * A plain-JavaScript bundle cannot export a schemastery `Config`, so the page
 * talks to these routes instead: read the effective config and the `dws`
 * environment, enumerate what can be chosen, save through the profile's config
 * editor, and send one test card.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * Prefix every route of this plugin lives under.
 *
 * The Host Connection service serves only what sits below its own `/api` prefix
 * (`packages/client/connection/src/api-path.ts`), so a Fetch route outside it is
 * never matched.
 */
export const API_BASE = '/api/decision-dingtalk'

/**
 * @typedef {object} HostApiInput
 * @property {any} [connection] Host Connection service, when this composition has one.
 * @property {any} [webServer] Host web server, the fallback for older compositions.
 * @property {any} ctx Plugin context.
 * @property {any} config Resolved config, read again on every request.
 * @property {{ warn: Function, debug: Function, info: Function }} logger Plugin logger.
 * @property {() => number} pending Number of decisions waiting on the chat.
 * @property {(text: string) => Promise<{ ok: boolean, error?: string }>} sendTest Send one test card.
 * @property {string} pluginName Package name, shown on the page.
 */

/**
 * Mount the routes on the Connection service.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @returns {() => void} Disposer.
 */
export function registerHostApi(input) {
  if (typeof input.connection?.fetch?.register === 'function') return registerFetchApi(input)
  if (typeof input.webServer?.register === 'function') return registerNodeApi(input)
  input.logger.warn('decision-dingtalk: this composition provides neither connection.fetch nor webServer; the settings page stays unavailable')
  return () => {}
}

/**
 * Register one route, tolerating a duplicate from a second apply of this plugin.
 *
 * A bundle row and a profile row can both mount the same plugin in one process;
 * the second mount finds the exact route already registered. Failing there would
 * tear down the first mount's routes with the failed fiber, so a duplicate is
 * recorded and skipped instead.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @param {string} path Route path.
 * @param {() => (() => unknown)} register Registration call.
 * @returns {() => void} Disposer for this route.
 */
function registerOnce(input, path, register) {
  try {
    const dispose = register()
    return () => { void dispose?.() }
  } catch (error) {
    const message = String(error?.message ?? error)
    if (!/already registered/u.test(message)) throw error
    input.logger.info(`decision-dingtalk: ${path} is already registered by another mount; keeping it`)
    return () => {}
  }
}

/**
 * Mount the routes as Fetch handlers on the Connection service.
 *
 * Preferred: requests pass DSH's own admission (cookie / Host / Origin) before
 * they reach a handler.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @returns {() => void} Disposer.
 */
function registerFetchApi(input) {
  const handlers = [
    ['/config', 'GET', () => configOnly(input)],
    ['/config', 'POST', (request) => save(input, request)],
    ['/probe', 'GET', () => probe(input)],
    ['/options', 'GET', () => options(input)],
    ['/members', 'GET', (request) => members(input, request)],
    ['/test', 'POST', () => sendTest(input)],
  ]
  // One route per path: the Connection registry keys exact routes by pathname,
  // so two registrations sharing a path make the second one throw.
  const byPath = new Map()
  for (const [path, method, handle] of handlers) {
    const entry = byPath.get(path) ?? { methods: [], handlers: new Map() }
    entry.methods.push(method)
    entry.handlers.set(method, handle)
    byPath.set(path, entry)
  }
  const disposers = [...byPath].map(([path, entry]) => registerOnce(
    input,
    `${API_BASE}${path}`,
    () => input.connection.fetch.register({
      path: `${API_BASE}${path}`,
      methods: entry.methods,
      requestBody: 'buffered',
      fetch: async (request) => {
        const handle = entry.handlers.get(request.method)
        if (handle === undefined) return json({ error: `不允许的方法 ${request.method}` }, 405)
        try {
          return await handle(request)
        } catch (error) {
          input.logger.warn(`decision-dingtalk: ${path} failed: ${String(error)}`)
          return json({ error: String(error?.message ?? error) }, 500)
        }
      },
    }),
  ))
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/**
 * Register one route, tolerating a duplicate from a second apply of this plugin.
 *
 * A bundle row and a profile row can both mount the same plugin in one process;
 * the second mount finds the exact route already registered. Failing there would
 * tear down the first mount's routes with the failed fiber, so a duplicate is
 * recorded and skipped instead.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @param {string} path Route path.
 * @param {() => (() => unknown)} register Registration call.
 * @returns {() => void} Disposer for this route.
 */
/**
 * Mount the routes on the raw web server, for compositions without a Connection service.
 *
 * `connection.fetch.register` arrived in DSH 0.1.2-alpha.1; a host older than
 * that (or one whose composition omits the service) still has `webServer`, so the
 * same answers stay reachable there. These routes then carry their own owner
 * check, because the web server only enforces "authenticated" for them.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @returns {() => void} Disposer.
 */
function registerNodeApi(input) {
  const handlers = [
    ['/config', 'GET', () => configOnly(input)],
    ['/config', 'POST', (request) => save(input, request)],
    ['/probe', 'GET', () => probe(input)],
    ['/options', 'GET', () => options(input)],
    ['/members', 'GET', (request) => members(input, request)],
    ['/test', 'POST', () => sendTest(input)],
  ]
  // One route per path: the web server rejects a duplicate path, so the two
  // methods of `/config` share a registration.
  const byPath = new Map()
  for (const [path, method, handle] of handlers) {
    const entry = byPath.get(path) ?? {}
    entry[method] = handle
    byPath.set(path, entry)
  }
  const disposers = [...byPath].map(([path, methods]) => input.webServer.register({
    kind: 'exact',
    path: `${API_BASE}${path}`,
    auth: 'required',
    handler: async (request, response, peer) => {
      // Older Host versions call a route handler with `(request, response)` and no
      // peer, so an absent peer means "the web server already authenticated this
      // request", not "somebody else". Only a present, non-owner peer is refused.
      if (peer !== undefined && peer?.principal?.kind !== 'owner') {
        return writeJson(response, 403, { error: '这个请求不是以本人身份发起的' })
      }
      const method = (request.method ?? 'GET').toUpperCase()
      const handle = methods[method]
      if (handle === undefined) {
        response.writeHead(405, { allow: Object.keys(methods).join(', ') })
        response.end()
        return
      }
      try {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const body = method === 'GET' ? undefined : JSON.stringify(await readNodeJson(request))
        const result = await handle(new Request(url, body === undefined ? { method } : { method, body }))
        writeJson(response, result.status, await result.json())
      } catch (error) {
        input.logger.warn(`decision-dingtalk: ${path} failed: ${String(error)}`)
        writeJson(response, 500, { error: String(error?.message ?? error) })
      }
    },
  }))
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/**
 * Drain a Node request body as JSON.
 * @param {any} request Node request.
 * @returns {Promise<any>} Parsed body, or an empty object.
 */
async function readNodeJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text === '' ? {} : JSON.parse(text)
}

/**
 * Write one JSON response on the Node path.
 * @param {any} response Node response.
 * @param {number} status Status code.
 * @param {any} body JSON body.
 * @returns {void}
 */
function writeJson(response, status, body) {
  if (response.writableEnded) return
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

/**
 * Report the effective config without touching the filesystem or a subprocess.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @returns {Response} Config payload.
 */
function configOnly(input) {
  const config = input.config()
  return json({ config: shape(config), pending: input.pending(), plugin: input.pluginName })
}

/**
 * Check the `dws` environment; this shells out, so the page asks after it has painted.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @returns {Promise<Response>} Probe payload.
 */
async function probe(input) {
  const config = input.config()
  return json({ dws: await probeDws(config.push.dws) })
}

/**
 * List what the reader may pick instead of typing an id.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @returns {Promise<Response>} Groups and bots `dws` reports.
 */
async function options(input) {
  const config = input.config()
  const [groups, bots] = await Promise.all([
    listGroups(config.push.dws).catch(error => ({ error: String(error?.message ?? error) })),
    listBots(config.push.dws).catch(error => ({ error: String(error?.message ?? error) })),
  ])
  return json({ groups, bots })
}

/**
 * List the people in one group, so the page can offer names instead of ids.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @param {Request} request Incoming request with `?group=`.
 * @returns {Promise<Response>} People with the id a chat message carries.
 */
async function members(input, request) {
  const group = new URL(request.url).searchParams.get('group') ?? ''
  if (group === '') return json({ error: '缺 group 参数' }, 400)
  const config = input.config()
  const { stdout } = await run(
    config.push.dws,
    ['chat', '+chat-members-list', '--conversation-id', group, '-f', 'json'],
    { timeout: 25_000, maxBuffer: 8 << 20 },
  )
  const page = JSON.parse(stdout)
  return json({
    users: (page?.users ?? [])
      .filter(row => typeof row?.openDingtalkId === 'string' && row.openDingtalkId !== '')
      .map(row => ({
        id: row.openDingtalkId,
        name: String(row.name ?? row.nick ?? row.openDingtalkId),
        role: row.memberRoleDesc,
      })),
  })
}

/**
 * Send one card, so the page can prove the channel end to end.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @returns {Promise<Response>} Delivery result.
 */
async function sendTest(input) {
  const result = await input.sendTest('### ✅ 决策通道自检\n这条来自设置页的「测试发送」。以后有会话等你拍板，卡会发到这里。')
  return json(result)
}

/**
 * Persist one patch through the profile's config editor.
 * @param {HostApiInput} input Wiring for this plugin load.
 * @param {Request} request Incoming request with the partial config.
 * @returns {Promise<Response>} The save result.
 */
async function save(input, request) {
  const editor = input.ctx.get?.('configEditor')
  const entry = input.ctx.fiber?.entry
  if (editor === undefined || entry === undefined) throw new Error('这个 profile 不允许写回插件配置')
  const patch = await request.json().catch(() => undefined)
  if (typeof patch !== 'object' || patch === null) return json({ error: '请求体不是对象' }, 400)
  await editor.edit(entry, current => merge(current, patch))
  // An ordinary field restarts the plugin, so the page re-reads /config for the new values.
  return json({ saved: true })
}

/**
 * Deep-merge a patch over the current row config, keeping unknown fields.
 * @param {any} current Current config.
 * @param {any} patch Partial config.
 * @returns {any} Merged config.
 */
function merge(current, patch) {
  const base = typeof current === 'object' && current !== null ? current : {}
  const next = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      next[key] = merge(base[key], value)
      continue
    }
    next[key] = value
  }
  return next
}

/**
 * Project the resolved config into the page's shape.
 * @param {any} config Resolved config.
 * @returns {object} Serializable config.
 */
function shape(config) {
  return {
    enabled: config.enabled,
    target: config.target,
    push: { mode: config.push.mode, robotCode: config.push.robotCode, webhookUrl: config.push.webhookUrl, maxBodyChars: config.push.maxBodyChars },
    read: { mode: config.read.mode, pollSeconds: config.read.pollSeconds, allowSenders: config.read.allowSenders },
    behavior: {
      answerInChat: config.behavior.answerInChat,
      requireToken: config.behavior.requireToken,
      textQuestions: config.behavior.textQuestions,
      includeSubagents: config.behavior.includeSubagents,
      completionNotify: config.behavior.completionNotify,
      completionOnlyUnread: config.behavior.completionOnlyUnread,
      atOnDecision: config.behavior.atOnDecision,
      ignoreSessionIdPrefixes: config.behavior.ignoreSessionIdPrefixes,
      completionMinSeconds: config.behavior.completionMinSeconds,
      quietHours: config.behavior.quietHours,
    },
    problems: config.problems,
  }
}

/**
 * Check whether `dws` exists and whether the operator is signed in.
 *
 * One call, `--readonly`: it reads the local snapshot instead of asking the
 * auth service, which is what made the first version of this check take 8s.
 * @param {string} cli The configured command.
 * @returns {Promise<object>} Probe result, never a rejection.
 */
async function probeDws(cli) {
  try {
    const { stdout } = await run(cli, ['auth', 'status', '--readonly', '-f', 'json'], { timeout: 6_000, maxBuffer: 1 << 20 })
    const auth = JSON.parse(stdout)
    return {
      path: cli,
      installed: true,
      version: auth?.version_check?.current,
      loggedIn: auth?.authenticated === true && auth?.token_valid !== false,
      expiresAt: auth?.expires_at,
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    // A missing binary and a rejected call read differently on the page.
    const missing = /ENOENT|not found/iu.test(message)
    return { path: cli, installed: !missing, loggedIn: false, error: message.slice(0, 300) }
  }
}

/**
 * Read the groups the operator belongs to.
 * @param {string} cli The configured command.
 * @returns {Promise<Array<{ id: string, name: string, memberCount?: number, kind: string }>>} Groups.
 */
async function listGroups(cli) {
  const { stdout } = await run(cli, ['chat', '+chat-list', '--limit', '50', '-f', 'json'], { timeout: 25_000, maxBuffer: 8 << 20 })
  const page = JSON.parse(stdout)
  const rows = page?.chats ?? page?.items ?? []
  return rows
    .filter(row => typeof row?.openConversationId === 'string' && typeof row?.name === 'string')
    .map(row => ({ id: row.openConversationId, name: row.name, memberCount: row.memberCount, kind: 'group' }))
}

/**
 * Read the robots this operator created.
 * @param {string} cli The configured command.
 * @returns {Promise<Array<{ code: string, name: string, kind: string }>>} Robots.
 */
async function listBots(cli) {
  const { stdout } = await run(cli, ['chat', 'bot', 'search', '--query', '', '-f', 'json'], { timeout: 25_000, maxBuffer: 4 << 20 })
  const page = JSON.parse(stdout)
  return (page?.robotList ?? [])
    .filter(row => typeof row?.robotCode === 'string')
    .map(row => ({ code: row.robotCode, name: String(row.robotName ?? row.robotCode), kind: 'bot' }))
}

/**
 * Write one JSON response.
 * @param {any} body JSON body.
 * @param {number} status Status code.
 * @returns {Response} Fetch response.
 */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}