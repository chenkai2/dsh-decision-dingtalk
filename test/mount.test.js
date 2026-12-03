import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'
import { API_BASE } from '../lib/host-api.js'

/** A Context stub whose injected scopes expose services through `reflect`. */
function context(services) {
  const logs = []
  const registered = []
  const ctx = {
    logger: () => ({
      info: (message) => logs.push(message),
      warn: (message) => logs.push(`WARN ${message}`),
      error() {},
      debug() {},
    }),
    get: () => undefined,
    on: () => () => {},
    effect: (run) => run(),
    inject: (names, callback) => {
      const name = names[0]
      const service = services[name]
      if (service === undefined) return
      callback({ effect: (run) => run(), reflect: { get: () => service } })
    },
    fiber: { entry: { id: 'decision-dingtalk' } },
  }
  return { ctx, logs, registered }
}

const routes = () => ({
  connection: { fetch: { register: (route) => { store.push(`fetch ${route.path}`); return () => {} } } },
  webServer: { register: (route) => { store.push(`web ${route.path} ${route.auth}`); return () => {} } },
})
let store = []

test('routes go through connection.fetch when the service is present', () => {
  store = []
  const harness = context({
    connection: { fetch: { register: (route) => { store.push(`fetch ${route.path}`); return () => {} } } },
    webServer: { register: (route) => { store.push(`web ${route.path}`); return () => {} } },
  })
  apply(harness.ctx, { target: 'oc', push: { robotCode: 'r' }, read: { mode: 'none' } })
  // 6 条路由归并为 5 个 path（/config 的 GET 与 POST 共用一次注册）
  assert.equal(store.length, 5)
  assert.ok(store.every(entry => entry.startsWith('fetch ')))
  assert.ok(store.every(entry => entry.includes(`${API_BASE}/`)))
  assert.match(harness.logs.join('\n'), /settings routes on connection\.fetch/u)
})

test('routes fall back to the web server when only that service exists', () => {
  store = []
  const harness = context({
    webServer: { register: (route) => { store.push(`web ${route.path} ${route.auth}`); return () => {} } },
  })
  apply(harness.ctx, { target: 'oc', push: { robotCode: 'r' }, read: { mode: 'none' } })
  assert.equal(store.length, 5)
  assert.ok(store.every(entry => entry.startsWith('web ')))
  assert.ok(store.every(entry => entry.endsWith('required')))
  assert.match(harness.logs.join('\n'), /settings routes on webServer/u)
})
