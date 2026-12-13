/**
 * Tests for the optional launch-file override on the restart button.
 *
 * Two layers are covered:
 *  - the pure resolution rules in lib/launch.js, and
 *  - the HTTP routes in index.js, exercised against a stub Host whose trust
 *    fence admits every request so the write path actually runs.
 *
 * The test never restarts DSH: it only reads the restart *capability* (GET),
 * which is side-effect free. POST /api/restart is deliberately not called —
 * that would launch the helper and end the process running the test.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  normalizeLaunch,
  validateExecutable,
  validateLaunch,
  resolveLaunchTarget,
  readLaunchConfig,
  writeLaunchConfig,
  EMPTY_LAUNCH,
} from '../lib/launch.js'

let pass = 0
let fail = 0
function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) { pass++; return }
  fail++
  console.log(`FAIL ${label}\n  actual:   ${a}\n  expected: ${e}`)
}
function ok(label, value, detail) {
  if (value) { pass++; return }
  fail++
  console.log(`FAIL ${label}${detail === undefined ? '' : ': ' + detail}`)
}

// --- pure rules ------------------------------------------------------------
check('normalize trims and drops non-strings', normalizeLaunch({ executable: '  C:\\x.exe  ', arguments: '  -a  ' }), {
  executable: 'C:\\x.exe',
  arguments: '-a',
})
check('normalize of junk yields empty', normalizeLaunch(null), { executable: '', arguments: '' })
check('empty is the default', EMPTY_LAUNCH, { executable: '', arguments: '' })

check('relative path is rejected', validateExecutable('wscript.exe').ok, false)
check('missing file is rejected', validateExecutable(path.join(os.tmpdir(), 'wg-does-not-exist.exe')).ok, false)
ok('this node executable is accepted', validateExecutable(process.execPath).ok)

// --- script-host validation ------------------------------------------------
// wscript/cscript without a script start nothing; a restart with such a target
// stops DSH and leaves the Script Host settings dialog instead.
const validateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-validate-'))
for (const name of ['wscript.exe', 'cscript.exe', 'launcher.exe']) {
  fs.writeFileSync(path.join(validateDir, name), '')
}
const dummyWscript = path.join(validateDir, 'wscript.exe')
const dummyCscript = path.join(validateDir, 'cscript.exe')
const dummyLauncher = path.join(validateDir, 'launcher.exe')

check('wscript without arguments is rejected', validateLaunch({ executable: dummyWscript, arguments: '' }).ok, false)
ok('wscript refusal names the missing 启动参数', validateLaunch({ executable: dummyWscript, arguments: '' }).error.includes('启动参数'))
check('wscript with a script argument is accepted', validateLaunch({ executable: dummyWscript, arguments: '//nologo "C:\\x.vbs"' }).ok, true)
check('cscript without arguments is rejected', validateLaunch({ executable: dummyCscript, arguments: '' }).ok, false)
check('a normal launcher without arguments is accepted', validateLaunch({ executable: dummyLauncher, arguments: '' }).ok, true)
check('an empty launch setting is accepted', validateLaunch(EMPTY_LAUNCH).ok, true)

const customTarget = resolveLaunchTarget({
  custom: { executable: 'C:\\Tools\\launcher.vbs', arguments: '//B' },
  defaultExecutable: 'C:\\DSH\\DSH NEXT.exe',
  defaultWorkingDirectory: 'C:\\DSH',
})
check('custom target keeps the chosen file', customTarget.executable, 'C:\\Tools\\launcher.vbs')
check('custom target keeps the arguments', customTarget.arguments, '//B')
check('custom target starts in the Host directory', customTarget.workingDirectory, 'C:\\DSH')
check('custom target is flagged', customTarget.isCustom, true)

const defaultTarget = resolveLaunchTarget({
  custom: EMPTY_LAUNCH,
  defaultExecutable: 'C:\\DSH\\DSH NEXT.exe',
  defaultWorkingDirectory: 'C:\\DSH',
})
check('default target is the Host executable', defaultTarget.executable, 'C:\\DSH\\DSH NEXT.exe')
check('default target has no arguments', defaultTarget.arguments, '')
check('default target is not custom', defaultTarget.isCustom, false)

// --- helper scripts shipped with the feature ------------------------------
const pickerPath = path.resolve('scripts', 'Pick-Executable.ps1')
ok('picker script exists', fs.existsSync(pickerPath), pickerPath)
const pickerBytes = fs.readFileSync(pickerPath)
// Windows PowerShell 5.1 reads a .ps1 without a BOM as ANSI, so a non-ASCII
// byte in this file would turn its strings into mojibake before it runs.
ok('picker script is ASCII-only', pickerBytes.every((byte) => byte < 128))
ok('restart helper exists', fs.existsSync(path.resolve('scripts', 'Restart-DSH.ps1')))
const powerPath = path.resolve('scripts', 'Power-PC.ps1')
ok('power helper script exists', fs.existsSync(powerPath), powerPath)
// Same rule as the picker: Windows PowerShell 5.1 reads a BOM-less .ps1 as
// ANSI, so a non-ASCII byte here would corrupt the script before it runs.
ok('power helper script is ASCII-only', fs.readFileSync(powerPath).every((byte) => byte < 128))

// --- config file round-trip ------------------------------------------------
const roundTripDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-launch-file-'))
const roundTripFile = path.join(roundTripDir, 'launch.json')
check('missing config reads as default', readLaunchConfig(roundTripFile), { executable: '', arguments: '' })
writeLaunchConfig(roundTripFile, { executable: 'C:\\A\\b.exe', arguments: 'x' })
check('written config reads back', readLaunchConfig(roundTripFile), { executable: 'C:\\A\\b.exe', arguments: 'x' })
fs.rmSync(roundTripDir, { recursive: true, force: true })

// --- HTTP routes against a stub Host --------------------------------------
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-launch-host-'))
process.env.LOCALAPPDATA = sandbox

const { apply } = await import('../index.js')

const routes = new Map()
const ctx = {
  logger: { info() {}, warn() {} },
  webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {} } },
  // Routes register as `auth: 'required'`; WebServer admits them before the
  // handler runs, so capturing the handler alone models an admitted request.
  effect: (fn) => fn(),
}
apply(ctx, {})

async function callOn(map, routePath, { method = 'GET', headers = {}, body } = {}) {
  const handler = map.get(routePath)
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
  await handler(req, res)
  return { status, body: chunks.length === 0 ? null : JSON.parse(chunks[0]) }
}

function call(routePath, options) {
  return callOn(routes, routePath, options)
}

const JSON_HEADERS = { host: '127.0.0.1:58511', 'content-type': 'application/json' }

let r = await call('/dsh-wake-guard/api/launch', { headers: JSON_HEADERS })
check('GET launch reports the default', r.body.isCustom, false)
check('GET launch effective exe is the Host exe', r.body.effectiveExecutable, process.execPath)
check('GET launch stored exe is empty', r.body.custom.executable, '')

r = await call('/dsh-wake-guard/api/launch', {
  method: 'POST', headers: JSON_HEADERS, body: { executable: 'wscript.exe' },
})
check('relative executable is refused', r.status, 400)
ok('relative refusal explains itself', typeof r.body.error === 'string' && r.body.error.includes('完整路径'))

r = await call('/dsh-wake-guard/api/launch', {
  method: 'POST', headers: JSON_HEADERS, body: { executable: path.join(sandbox, 'nope', 'x.exe') },
})
check('missing executable is refused', r.status, 400)
check('missing refusal says not found', r.body.error, '文件不存在')

r = await call('/dsh-wake-guard/api/launch', { method: 'POST', headers: JSON_HEADERS, body: {} })
check('missing field is refused', r.status, 400)

r = await call('/dsh-wake-guard/api/launch', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: { executable: process.execPath, arguments: '--flag' },
})
check('valid override is saved', r.status, 200)
check('saved override is custom', r.body.isCustom, true)
check('saved override keeps arguments', r.body.custom.arguments, '--flag')

const savedFile = path.join(sandbox, 'dsh-wake-guard-launch.json')
ok('override is persisted to disk', fs.existsSync(savedFile), savedFile)
check('persisted executable matches', JSON.parse(fs.readFileSync(savedFile, 'utf8')).executable, process.execPath)

r = await call('/dsh-wake-guard/api/restart', { headers: JSON_HEADERS })
check('restart capability carries the launch override', r.body.launch.isCustom, true)
check('a custom target uses the helper method', r.body.method, 'helper')
check('a custom target is restartable here', r.body.available, true)

r = await call('/dsh-wake-guard/api/launch', {
  method: 'POST', headers: JSON_HEADERS, body: { executable: dummyWscript, arguments: '' },
})
check('wscript without a script argument is refused', r.status, 400)
ok('refusal names the missing 启动参数', typeof r.body.error === 'string' && r.body.error.includes('启动参数'))

r = await call('/dsh-wake-guard/api/launch', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: { executable: dummyWscript, arguments: '//nologo "C:\\x.vbs"' },
})
check('wscript with a script argument is accepted', r.status, 200)
check('accepted wscript keeps its arguments', r.body.custom.arguments, '//nologo "C:\\x.vbs"')

r = await call('/dsh-wake-guard/api/launch', {
  method: 'POST', headers: JSON_HEADERS, body: { executable: '', arguments: '' },
})
check('clearing restores the default', r.status, 200)
check('cleared setting is not custom', r.body.isCustom, false)
check('cleared setting resolves to the Host exe', r.body.effectiveExecutable, process.execPath)

fs.rmSync(sandbox, { recursive: true, force: true })

// --- a config saved by an earlier version must not restart either ---------
// The save route now rejects this, but a config written before that guard
// existed is still on disk. Restart must refuse it instead of stopping DSH.
const invalidSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-launch-invalid-'))
const invalidWscript = path.join(invalidSandbox, 'wscript.exe')
fs.writeFileSync(invalidWscript, '')
process.env.LOCALAPPDATA = invalidSandbox
writeLaunchConfig(path.join(invalidSandbox, 'dsh-wake-guard-launch.json'), {
  executable: invalidWscript,
  arguments: '',
})

const routes2 = new Map()
const ctx2 = {
  logger: { info() {}, warn() {} },
  webServer: { register: (r) => { routes2.set(r.path, r.handler); return () => {} } },
  effect: (fn) => fn(),
}
apply(ctx2, {})

const invalidCapability = await callOn(routes2, '/dsh-wake-guard/api/restart', { headers: JSON_HEADERS })
check('a saved invalid target disables restart', invalidCapability.body.available, false)
ok('a saved invalid target explains why', String(invalidCapability.body.launchProblem || '').includes('启动参数'))

const invalidRestart = await callOn(routes2, '/dsh-wake-guard/api/restart', {
  method: 'POST', headers: JSON_HEADERS, body: {},
})
check('POST restart refuses a saved invalid target', invalidRestart.status, 501)
ok('POST refusal carries the launch problem', String(invalidRestart.body.error || '').includes('启动参数'))

fs.rmSync(invalidSandbox, { recursive: true, force: true })
fs.rmSync(validateDir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
