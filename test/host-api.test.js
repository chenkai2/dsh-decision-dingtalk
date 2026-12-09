import assert from 'node:assert/strict'
import test from 'node:test'
import { API_BASE, registerHostApi } from '../lib/host-api.js'
import { resolveConfig } from '../lib/config.js'

/** A Connection service that records routes and hands back their handlers. */
function fakeConnection() {
  const routes = new Map()
  return {
    routes,
    fetch: {
      register(route) {
        const key = `${route.methods.join(',')} ${route.path}`
        if (routes.has(key)) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
        routes.set(key, route)
        return async () => routes.delete(key)
      },
    },
  }
}

/** A web server stub that records the Node-style routes. */
function fakeWebServer() {
  const routes = []
  return {
    routes,
    register(route) {
      routes.push(route)
      return () => {}
    },
  }
}

/** Apply the routes with a canned config. */
function mount(overrides = {}) {
  const connection = fakeConnection()
  const webServer = fakeWebServer()
  const config = resolveConfig({ target: 'oc_group', push: { robotCode: 'r' }, read: { mode: 'none' } })
  const dispose = registerHostApi({
    connection,
    webServer,
    ctx: { get: () => undefined, fiber: { entry: { id: 'x' } } },
    config: () => config,
    logger: { warn() {}, debug() {}, info() {} },
    pending: () => 3,
    sendTest: async () => ({ ok: true }),
    pluginName: 'pkg',
    ...overrides,
  })
  return { connection, webServer, dispose }
}

/** One route's Fetch handler. */
function fetcher(connection, key) {
  return connection.routes.get(key).fetch
}

test('one Fetch route per path, with both methods on /config', () => {
  const { connection, webServer, dispose } = mount()
  assert.deepEqual([...connection.routes.keys()].sort(), [
    'GET /api/decision-dingtalk/members',
    'GET /api/decision-dingtalk/options',
    'GET /api/decision-dingtalk/probe',
    'GET,POST /api/decision-dingtalk/config',
    'POST /api/decision-dingtalk/test',
  ])
  for (const route of connection.routes.values()) assert.equal(route.requestBody, 'buffered')
  assert.equal(webServer.routes.length, 0, '连接服务在时不走 webServer')
  dispose()
  assert.equal(connection.routes.size, 0)
})

test('a second mount keeps the routes instead of throwing', () => {
  const { connection, dispose } = mount()
  // 同一个进程里再次 apply：路径已注册，不能抛错，也不能把第一次的注册带走
  const again = registerHostApi({
    connection,
    ctx: { get: () => undefined, fiber: { entry: { id: 'x' } } },
    config: () => resolveConfig({ target: 'oc_group', push: { robotCode: 'r' }, read: { mode: 'none' } }),
    logger: { warn() {}, debug() {}, info() {} },
    pending: () => 0,
    sendTest: async () => ({ ok: true }),
    pluginName: 'pkg',
  })
  assert.equal(connection.routes.size, 5)
  again()
  assert.equal(connection.routes.size, 5, '第二次的 disposer 不应删掉别人的路由')
  dispose()
})

test('the config route answers without touching dws', async () => {
  const { connection, dispose } = mount()
  const response = await fetcher(connection, 'GET,POST /api/decision-dingtalk/config')(
    new Request(`http://localhost${API_BASE}/config`),
  )
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.pending, 3)
  assert.equal(body.config.target.id, 'oc_group')
  assert.equal(body.plugin, 'pkg')
  dispose()
})

test('an unsupported method on a known path is refused', async () => {
  const { connection, dispose } = mount()
  const response = await fetcher(connection, 'GET,POST /api/decision-dingtalk/config')(
    new Request(`http://localhost${API_BASE}/config`, { method: 'PUT' }),
  )
  assert.equal(response.status, 405)
  dispose()
})

test('the members route refuses a request without a group', async () => {
  const { connection, dispose } = mount()
  const response = await fetcher(connection, 'GET /api/decision-dingtalk/members')(
    new Request(`http://localhost${API_BASE}/members`),
  )
  assert.equal(response.status, 400)
  dispose()
})

test('a handler failure becomes a JSON 500 instead of a rejected promise', async () => {
  const { connection, dispose } = mount({ pending: () => { throw new Error('boom') } })
  const response = await fetcher(connection, 'GET,POST /api/decision-dingtalk/config')(
    new Request(`http://localhost${API_BASE}/config`),
  )
  assert.equal(response.status, 500)
  assert.match((await response.json()).error, /boom/)
  dispose()
})

test('without a Connection service the routes fall back to the web server', async () => {
  const { webServer, dispose } = mount({ connection: undefined })
  assert.equal(webServer.routes.length, 5)
  for (const route of webServer.routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'required', '回退路径必须要求登录态')
  }
  dispose()
})

test('a non-owner is refused on the fallback path', async () => {
  const { webServer } = mount({ connection: undefined })
  const route = webServer.routes.find(entry => entry.path.endsWith('/config'))
  const response = { writableEnded: false, writeHead(code) { this.status = code }, end() { this.writableEnded = true } }
  await route.handler({ method: 'GET', url: '/api/decision-dingtalk/config', [Symbol.asyncIterator]: async function* () {} }, response, { principal: { kind: 'viewer' } })
  assert.equal(response.status, 403)
})

test('the fallback answers a normal GET with JSON', async () => {
  const { webServer } = mount({ connection: undefined })
  const route = webServer.routes.find(entry => entry.path.endsWith('/config'))
  const response = {
    writableEnded: false,
    writeHead(code) { this.status = code },
    end(body) { this.writableEnded = true; this.body = body },
  }
  await route.handler({ method: 'GET', url: '/api/decision-dingtalk/config', [Symbol.asyncIterator]: async function* () {} }, response, { principal: { kind: 'owner' } })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.body).pending, 3)
})
test('a fallback route without peer identity is served, not refused', async () => {
  const { webServer } = mount({ connection: undefined })
  const route = webServer.routes.find(entry => entry.path.endsWith('/config'))
  const response = {
    writableEnded: false,
    writeHead(code) { this.status = code },
    end(body) { this.writableEnded = true; this.body = body },
  }
  // 0.2.0-rc.2 / 0.2.1-rc.5 的 WebRoute.handler 只有 (req, res)
  await route.handler({ method: 'GET', url: '/api/decision-dingtalk/config', [Symbol.asyncIterator]: async function* () {} }, response)
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.body).pending, 3)
})

test('a fallback route still refuses a different present principal', async () => {
  const { webServer } = mount({ connection: undefined })
  const route = webServer.routes.find(entry => entry.path.endsWith('/config'))
  const response = { writableEnded: false, writeHead(code) { this.status = code }, end() { this.writableEnded = true } }
  await route.handler(
    { method: 'GET', url: '/api/decision-dingtalk/config', [Symbol.asyncIterator]: async function* () {} },
    response,
    { principal: { kind: 'viewer' } },
  )
  assert.equal(response.status, 403)
})
