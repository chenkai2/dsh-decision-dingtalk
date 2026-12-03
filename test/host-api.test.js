import assert from 'node:assert/strict'
import test from 'node:test'
import { API_BASE, registerHostApi } from '../lib/host-api.js'
import { resolveConfig } from '../lib/config.js'

/** A Connection service that records routes and calls the handler. */
function fakeConnection() {
  const routes = new Map()
  return {
    routes,
    fetch: {
      register(route) {
        routes.set(`${route.methods.join(',')} ${route.path}`, route)
        return () => routes.delete(`${route.methods.join(',')} ${route.path}`)
      },
    },
  }
}

/** Apply the routes with a canned config. */
function mount(overrides = {}) {
  const connection = fakeConnection()
  const config = resolveConfig({ target: 'oc_group', push: { robotCode: 'r' }, read: { mode: 'none' } })
  const dispose = registerHostApi({
    connection,
    ctx: { get: () => undefined, fiber: { entry: { id: 'x' } } },
    config: () => config,
    logger: { warn() {}, debug() {}, info() {} },
    pending: () => 3,
    sendTest: async () => ({ ok: true }),
    pluginName: 'pkg',
    ...overrides,
  })
  return { connection, dispose }
}

test('every route is registered on the Connection service', () => {
  const { connection, dispose } = mount()
  assert.deepEqual([...connection.routes.keys()].sort(), [
    'GET /api/decision-dingtalk/config',
    'GET /api/decision-dingtalk/members',
    'GET /api/decision-dingtalk/options',
    'GET /api/decision-dingtalk/probe',
    'POST /api/decision-dingtalk/config',
    'POST /api/decision-dingtalk/test',
  ])
  for (const route of connection.routes.values()) assert.equal(route.requestBody, 'buffered')
  dispose()
  assert.equal(connection.routes.size, 0)
})

test('the config route answers without touching dws', async () => {
  const { connection, dispose } = mount()
  const response = await connection.routes.get('GET /api/decision-dingtalk/config').fetch(
    new Request(`http://localhost${API_BASE}/config`),
  )
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.pending, 3)
  assert.equal(body.config.target.id, 'oc_group')
  assert.equal(body.plugin, 'pkg')
  dispose()
})

test('the members route refuses a request without a group', async () => {
  const { connection, dispose } = mount()
  const response = await connection.routes.get('GET /api/decision-dingtalk/members').fetch(
    new Request(`http://localhost${API_BASE}/members`),
  )
  assert.equal(response.status, 400)
  dispose()
})

test('a handler failure becomes a JSON 500 instead of a rejected promise', async () => {
  const { connection, dispose } = mount({
    pending: () => { throw new Error('boom') },
  })
  const response = await connection.routes.get('GET /api/decision-dingtalk/config').fetch(
    new Request(`http://localhost${API_BASE}/config`),
  )
  assert.equal(response.status, 500)
  assert.match((await response.json()).error, /boom/)
  dispose()
})

test('without a Connection service the routes fall back to the web server', async () => {
  const routes = []
  const dispose = registerHostApi({
    ctx: { get: () => undefined, fiber: { entry: { id: 'x' } } },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    config: () => resolveConfig({ target: 'oc_group', push: { robotCode: 'r' }, read: { mode: 'none' } }),
    logger: { warn() {}, debug() {}, info() {} },
    pending: () => 2,
    sendTest: async () => ({ ok: true }),
    pluginName: 'pkg',
  })
  // 6 条路由归并成 5 个 path（/config 的 GET 与 POST 共用一次注册）
  assert.equal(routes.length, 5)
  for (const route of routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'required', '回退路径必须要求登录态')
  }
  dispose()
})

test('a non-owner is refused on the fallback path', async () => {
  let handler
  registerHostApi({
    ctx: { get: () => undefined, fiber: { entry: { id: 'x' } } },
    webServer: { register: (route) => { if (route.path.endsWith('/config')) handler = route.handler; return () => {} } },
    config: () => resolveConfig({ target: 'oc', push: { robotCode: 'r' }, read: { mode: 'none' } }),
    logger: { warn() {}, debug() {}, info() {} },
    pending: () => 0,
    sendTest: async () => ({ ok: true }),
    pluginName: 'p',
  })
  const response = { writableEnded: false, writeHead(code) { this.status = code }, end() { this.writableEnded = true } }
  await handler({ method: 'GET', url: '/decision-dingtalk/config', [Symbol.asyncIterator]: async function* () {} }, response, { principal: { kind: 'viewer' } })
  assert.equal(response.status, 403)
})

test('the fallback answers a normal GET with JSON', async () => {
  let handler
  registerHostApi({
    ctx: { get: () => undefined, fiber: { entry: { id: 'x' } } },
    webServer: { register: (route) => { if (route.path.endsWith('/config')) handler = route.handler; return () => {} } },
    config: () => resolveConfig({ target: 'oc', push: { robotCode: 'r' }, read: { mode: 'none' } }),
    logger: { warn() {}, debug() {}, info() {} },
    pending: () => 5,
    sendTest: async () => ({ ok: true }),
    pluginName: 'p',
  })
  const response = {
    writableEnded: false,
    writeHead(code) { this.status = code },
    end(body) { this.writableEnded = true; this.body = body },
  }
  await handler({ method: 'GET', url: '/decision-dingtalk/config', [Symbol.asyncIterator]: async function* () {} }, response, { principal: { kind: 'owner' } })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.body).pending, 5)
})
