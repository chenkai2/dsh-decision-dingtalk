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
    'GET /decision-dingtalk/config',
    'GET /decision-dingtalk/members',
    'GET /decision-dingtalk/options',
    'GET /decision-dingtalk/probe',
    'POST /decision-dingtalk/config',
    'POST /decision-dingtalk/test',
  ])
  for (const route of connection.routes.values()) assert.equal(route.requestBody, 'buffered')
  dispose()
  assert.equal(connection.routes.size, 0)
})

test('the config route answers without touching dws', async () => {
  const { connection, dispose } = mount()
  const response = await connection.routes.get('GET /decision-dingtalk/config').fetch(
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
  const response = await connection.routes.get('GET /decision-dingtalk/members').fetch(
    new Request(`http://localhost${API_BASE}/members`),
  )
  assert.equal(response.status, 400)
  dispose()
})

test('a handler failure becomes a JSON 500 instead of a rejected promise', async () => {
  const { connection, dispose } = mount({
    pending: () => { throw new Error('boom') },
  })
  const response = await connection.routes.get('GET /decision-dingtalk/config').fetch(
    new Request(`http://localhost${API_BASE}/config`),
  )
  assert.equal(response.status, 500)
  assert.match((await response.json()).error, /boom/)
  dispose()
})
