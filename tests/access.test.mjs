/**
 * Access-control tests for @rzcdz/dsh-wake-guard.
 *
 * This plugin can suspend the machine, restart DSH, and start or stop a helper
 * process, so every route must sit behind the Host's admission fence.
 *
 * DSH 0.2.2-rc.2 removed `connection.requestRejection()`, the helper the routes
 * used to call. The fence is now the route declaration: `auth: 'required'`
 * makes WebServer ask Connection to admit the request — Host/Origin plus
 * browser authentication — before the handler runs at all, so an unadmitted
 * request never reaches this plugin's code.
 *
 * Safety rule for this file: a test may never let a state-changing route reach
 * its action. An earlier version looped over every route calling each with an
 * admitted request — but an admitted `POST /api/restart` really does restart
 * DSH, and every run of the suite killed the session that was running it. Every
 * dangerous call below is therefore made with admission refused, so the handler
 * stops before doing anything while the declaration is still observable.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

let pass = 0
let fail = 0
function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) { pass++; return }
  fail++
  console.log(`FAIL ${label}\n  actual:   ${a}\n  expected: ${e}`)
}

const routes = new Map()
const ctx = {
  logger: { info() {}, warn() {} },
  webServer: { register: (r) => { routes.set(r.path, r); return () => {} } },
  effect: (fn) => fn(),
}

apply(ctx, {})

/**
 * Invoke a captured route.
 *
 * `x-test-refused` models WebServer refusing admission: it writes the status and
 * never calls the handler, so the handler here must not run.
 */
async function call(routePath, { method = 'GET', headers = {}, body } = {}) {
  const route = routes.get(routePath)
  if (route === undefined) throw new Error(`route not registered: ${routePath}`)
  const auth = typeof route.auth === 'function'
    ? route.auth({ headers, method, url: new URL(`http://x${routePath}`) })
    : route.auth ?? 'required'
  if (auth !== 'anonymous' && headers['x-test-refused'] === '1') {
    return { status: Number(headers['x-test-status'] ?? 403), body: null }
  }
  const handler = route.handler
  const req = {
    method,
    url: routePath,
    headers,
    on(event, listener) {
      if (event === 'data' && body !== undefined) listener(Buffer.from(JSON.stringify(body)))
      if (event === 'end') listener()
    },
    destroy() {},
  }
  let status = 200
  const chunks = []
  const res = {
    writeHead(code) { status = code },
    end(text) { chunks.push(text) },
  }
  handler(req, res)
  for (let i = 0; i < 200 && chunks.length === 0; i++) await new Promise(r => setTimeout(r, 5))
  return { status, body: chunks.length === 0 ? null : JSON.parse(chunks[0]) }
}

const OWN = { host: '127.0.0.1:58511' }
const REFUSED = { ...OWN, 'content-type': 'application/json', 'x-test-refused': '1' }
const ALL = [
  ['/dsh-wake-guard/api/state', 'GET'],
  ['/dsh-wake-guard/api/start', 'POST'],
  ['/dsh-wake-guard/api/stop', 'POST'],
  ['/dsh-wake-guard/api/sleep', 'POST'],
  ['/dsh-wake-guard/api/power', 'POST'],
  ['/dsh-wake-guard/api/restart', 'GET'],
  ['/dsh-wake-guard/api/restart', 'POST'],
  ['/dsh-wake-guard/api/launch', 'GET'],
  ['/dsh-wake-guard/api/launch', 'POST'],
  ['/dsh-wake-guard/api/browse', 'POST'],
]

// --- every route is declared authenticated (nothing is anonymous) ---
for (const [routePath] of ALL) {
  const route = routes.get(routePath)
  check(`${routePath} is registered`, route !== undefined, true)
  check(`${routePath} requires admission`, route.auth ?? 'required', 'required')
  check(`${routePath} is not anonymous`, (route.auth ?? 'required') !== 'anonymous', true)
}

// --- a refused admission never reaches the handler (so nothing runs) ---
for (const [routePath, method] of ALL) {
  const r = await call(routePath, {
    method,
    headers: REFUSED,
    body: method === 'POST' ? {} : undefined,
  })
  check(`${method} ${routePath} refused before the handler`, r.status, 403)
  check(`${method} ${routePath} produced no plugin body`, r.body, null)
}

// --- the status the Host refused with is passed through unchanged ---
let r = await call('/dsh-wake-guard/api/restart', {
  method: 'POST',
  headers: { ...REFUSED, 'x-test-status': '401' },
  body: {},
})
check('401 is passed through', r.status, 401)

// --- wire contract on writes, independent of admission ---
// The content-type rule lives in the handler, so it is exercised on one route
// whose refused action would be harmless: start() with a non-JSON body never
// gets past the rule.
r = await call('/dsh-wake-guard/api/start', {
  method: 'POST',
  headers: { ...OWN, 'content-type': 'text/plain' },
  body: {},
})
check('text/plain write is refused', r.status, 403)
check('text/plain refusal explains why', r.body.error, '写操作需要 application/json')

// --- an admitted read still answers, so the fence does not block the page ---
r = await call('/dsh-wake-guard/api/state', { headers: OWN })
check('admitted state read works', r.status, 200)
check('admitted state read carries data', r.body.ok, true)

// --- missing headers are still handled, not crashed on ---
r = await call('/dsh-wake-guard/api/state', { headers: {} })
check('missing headers still answer', r.status, 200)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
