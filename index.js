/**
 * Host half of @chenkai114/dsh-decision-dingtalk.
 *
 * Watches the decisions any Session is waiting on, forwards them to DingTalk,
 * and settles them from a chat reply or from the workstation, whichever answers
 * first. The same row also serves the settings section through host routes.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { resolveConfig } from './lib/config.js'
import { createBridge } from './lib/bridge.js'
import { createTransport } from './lib/transport.js'
import { registerHostApi } from './lib/host-api.js'

export const name = 'decision-dingtalk'

/** Package identity shown on the settings page. */
const PACKAGE_NAME = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).name

/** Where the load diagnostics go when tracing is on. */
const TRACE_FILE = '/tmp/decision-dingtalk-trace.log'

/** Tracing is off unless this is set; a mount failure is otherwise only a log line. */
const TRACE_ENABLED = process.env.DSH_DECISION_DINGTALK_TRACE === '1'

/**
 * Append one diagnostic line.
 * @param {string} message What happened.
 * @returns {void}
 */
function trace(message) {
  if (!TRACE_ENABLED && !/^(catalog|sessionQuery|notice|completion|skip|sent)/u.test(message)) return
  try {
    appendFileSync(TRACE_FILE, `${new Date().toISOString()} ${message}\n`)
  } catch {
    // Diagnostics must never break loading.
  }
}

/**
 * Install the bridge and its settings routes for this profile.
 * @param {any} ctx Plugin context.
 * @param {unknown} rawConfig The row's `config`.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const logger = ctx.logger(name)
  const config = resolveConfig(rawConfig)
  // The routes answer even when the bridge is inert, so the page can show why.
  ctx.effect(() => {
    try {
      return start(ctx, config, logger)
    } catch (error) {
      trace(`apply failed: ${error?.message ?? error}`)
      throw error
    }
  }, 'decision-dingtalk: bridge and settings routes')
}

/**
 * Build the bridge and mount the settings routes.
 * @param {any} ctx Plugin context.
 * @param {any} config Resolved config.
 * @param {any} logger Plugin logger.
 * @returns {() => void} Disposer for this load.
 */
function start(ctx, config, logger) {
  if (config.problems.length > 0) logger.warn(`not active yet: ${config.problems.join('; ')}`)
  else logger.info(`watching decisions, push=${config.push.mode} read=${config.read.mode} `
    + `target=${config.target.kind}:${config.target.id}`)

  const bridge = config.problems.length > 0 || !config.enabled
    ? undefined
    : createBridge({ ctx, config, transport: createTransport(config, logger), logger, trace })

  // Prefer the Host Connection service (its admission checks every request);
  // fall back to the raw web server, which only enforces "authenticated".
  let mounted = false
  const mount = (scope, extra) => {
    if (mounted) return
    // Claim the mount only when this service can actually take the routes: a
    // Connection without `fetch` must not stop the web server from trying.
    if (typeof extra.connection?.fetch?.register !== 'function'
      && typeof extra.webServer?.register !== 'function') return
    mounted = true
    const transport = extra.connection !== undefined ? 'connection.fetch' : 'webServer'
    logger.info(`settings routes on ${transport}`)
    trace(`mounting on ${transport}`)
    scope.effect(() => {
      try {
        return registerHostApi({
          // The plugin's own context: `ctx.fiber.entry` is the config row the editor writes.
          ctx,
          ...extra,
          config: () => config,
          logger,
          pending: () => bridge?.pending() ?? 0,
          sendTest: async (text) => {
            if (bridge === undefined) return { ok: false, error: `还不能发送：${config.problems.join('；') || '插件未启用'}` }
            return bridge.sendTest(text)
          },
          pluginName: PACKAGE_NAME,
        })
      } catch (error) {
        trace(`registerHostApi threw: ${error?.message ?? error}`)
        throw error
      }
    }, 'decision-dingtalk: settings routes')
  }

  /**
   * Read one service from an inject scope.
   * @param {any} scope Injected scope.
   * @param {string} serviceName Service name.
   * @returns {any} The service, or undefined.
   */
  const readService = (scope, serviceName) => {
    try {
      return scope?.reflect?.get?.(serviceName)
    } catch (error) {
      trace(`read ${serviceName} threw: ${error?.message ?? error}`)
      return undefined
    }
  }

  // Both services are only reachable through an inject scope; `ctx.get` returns
  // nothing in this Cordis version, which silently degraded titles and the
  // subagent filter.
  if (bridge !== undefined) {
    ctx.inject(['sessions'], scope => {
      const catalog = readService(scope, 'sessions')
      if (catalog !== undefined) bridge.attachSessionCatalog(catalog)
    })
    ctx.inject(['sessionQuery'], scope => {
      const query = readService(scope, 'sessionQuery')
      if (query !== undefined) bridge.attachSessionQuery(query)
    })
  }

  // Unread-driven mode needs the Host reading state the session row's dot uses.
  if (config.behavior.completionOnlyUnread === true && bridge !== undefined) {
    ctx.inject(['sessionStatus'], scope => {
      const status = readService(scope, 'sessionStatus')
      if (status === undefined) {
        logger.warn('completionOnlyUnread is on but this composition has no sessionStatus; '
          + 'falling back to the timed completion notice')
        return
      }
      scope.effect(() => {
        bridge.attachReadingState(status)
        return () => {}
      }, 'decision-dingtalk: unread completions')
    })
  }

  // A service is only readable inside its inject scope; `ctx.root` throws without one.
  ctx.inject(['connection'], scope => mount(scope, { connection: readService(scope, 'connection') }))
  ctx.inject(['webServer'], scope => mount(scope, { webServer: readService(scope, 'webServer') }))

  return () => { bridge?.dispose() }
}