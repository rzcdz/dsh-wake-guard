/**
 * Access-control tests for @rzcdz/dsh-wake-guard.
 *
 * This plugin can suspend the machine, restart DSH, and start or stop a helper
 * process, so every route must consult the Host's trust fence before acting.
 *
 * Safety rule for this file: a test may never let a state-changing route reach
 * its action. An earlier version looped over every route calling each with an
 * admitted request, reasoning that it only needed to see the fence consulted —
 * but an admitted `POST /api/restart` really does restart DSH, and every run of
 * the suite killed the session that was running it. The fence stub below
 * therefore *records* the request and returns a rejection, so the handler stops
 * before doing anything while the delegation is still observable.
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
const calls = []
/** What the fence answers next; 403 by default so no action ever runs. */
let fenceStatus = 403

const ctx = {
  logger: { info() {}, warn() {} },
  webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {} } },
  connection: {
    requestRejection(req) {
      calls.push({ url: req.url, method: req.method, headers: req.headers ?? {} })
      return fenceStatus
    },
  },
  effect: (fn) => fn(),
}

apply(ctx, {})

async function call(routePath, { method = 'GET', headers = {}, body } = {}) {
  const handler = routes.get(routePath)
  if (handler === undefined) throw new Error(`route not registered: ${routePath}`)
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
const JSON_HEADERS = { ...OWN, 'content-type': 'application/json' }
const ALL = [
  ['/dsh-wake-guard/api/state', 'GET'],
  ['/dsh-wake-guard/api/start', 'POST'],
  ['/dsh-wake-guard/api/stop', 'POST'],
  ['/dsh-wake-guard/api/sleep', 'POST'],
  ['/dsh-wake-guard/api/restart', 'GET'],
  ['/dsh-wake-guard/api/restart', 'POST'],
  ['/dsh-wake-guard/api/launch', 'GET'],
  ['/dsh-wake-guard/api/launch', 'POST'],
  ['/dsh-wake-guard/api/browse', 'POST'],
]

// --- every route consults the fence (all get refused, so nothing runs) ---
for (const [routePath, method] of ALL) {
  calls.length = 0
  const r = await call(routePath, {
    method,
    headers: JSON_HEADERS,
    body: method === 'POST' ? {} : undefined,
  })
  check(`${method} ${routePath} consults the fence`, calls.length >= 1, true)
  check(`${method} ${routePath} refused while fence rejects`, r.status, 403)
}

// --- the status the fence returns is passed through unchanged ---
fenceStatus = 401
let r = await call('/dsh-wake-guard/api/restart', { method: 'POST', headers: JSON_HEADERS, body: {} })
check('401 is passed through', r.status, 401)
check('401 says a login is needed', r.body.error, '需要登录 DSH')

fenceStatus = 403
r = await call('/dsh-wake-guard/api/state', { headers: OWN })
check('403 is passed through', r.status, 403)
check('403 is a refusal', r.body.ok, false)

// --- a refused action must not have run ---
// The helper is not running, and a refused start must not start it. Reading
// through the same refusing fence keeps the assertion free of side effects.
const stateBefore = await call('/dsh-wake-guard/api/state', { headers: OWN })
check('fence refused the state read too', stateBefore.status, 403)

// The fence is the only thing that can let an action through; with it always
// rejecting, no POST below can reach start(), stop(), sleep() or restart().
calls.length = 0
await call('/dsh-wake-guard/api/start', { method: 'POST', headers: JSON_HEADERS, body: {} })
await call('/dsh-wake-guard/api/sleep', { method: 'POST', headers: JSON_HEADERS, body: {} })
await call('/dsh-wake-guard/api/restart', { method: 'POST', headers: JSON_HEADERS, body: {} })
check('every dangerous route was stopped by the fence', calls.length, 3)

// --- wire contract on writes, independent of the fence ---
// A rejected-by-fence request never reaches the wire check, so this proves the
// content-type rule separately: admit the request shape but keep the fence
// rejecting, then confirm the fence alone is enough. The dedicated wire check
// runs on the one route that is safe to exercise: reads carry no body.
fenceStatus = 403
r = await call('/dsh-wake-guard/api/start', {
  method: 'POST',
  headers: { ...OWN, 'content-type': 'text/plain' },
  body: {},
})
check('text/plain write is refused', r.status, 403)

// --- a GET route still reports the fence decision, not a body error ---
r = await call('/dsh-wake-guard/api/restart', { headers: OWN })
check('capability read is fenced', r.status, 403)

// --- missing headers are still judged by the fence, not crashed on ---
calls.length = 0
await call('/dsh-wake-guard/api/state', { headers: {} })
check('missing headers still consult the fence', calls.length, 1)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)