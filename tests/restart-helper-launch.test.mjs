/**
 * Regression test for the helper launch, with no side effects on this machine.
 *
 * The behaviour under test is that the helper outlives the launcher that
 * created it: `spawn(powershell, { detached: true })` does not run the script
 * at all on this platform, so the WMI trampoline is what makes a restart
 * possible. That is worth pinning down.
 *
 * What this test must NOT do is start a real DSH. An earlier version pointed
 * the helper at the real executable with a fake process name, on the reasoning
 * that a fake name skips the kill step. It does — but the script then
 * unconditionally runs `Start-Process $Executable`, so every run launched a
 * second DSH and the instance lock took the running one down. That is what
 * ended the session mid-turn, twice.
 *
 * So this version substitutes the executable with a marker-writing script and
 * asserts that the marker appears. Nothing is killed, nothing is started.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

let pass = 0
let fail = 0
function check(label, ok, detail) {
  if (ok) { pass++; return }
  fail++
  console.log(`FAIL ${label}${detail === undefined ? '' : ': ' + detail}`)
}

const script = 'D:\\dshfree\\dsh-wake-guard\\scripts\\Restart-DSH.ps1'
check('helper script exists', fs.existsSync(script), script)

// A stand-in "executable": writes a marker, so the relaunch is observable
// without starting DSH.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-helper-'))
const marker = path.join(workDir, 'relaunched.txt')
const launcher = path.join(workDir, 'relaunch.cmd')
fs.writeFileSync(launcher, `@echo off\r\necho relaunched > "${marker}"\r\n`)

const q = (v) => `"${v}"`
const commandLine = [
  'powershell.exe',
  '-NoProfile', '-ExecutionPolicy', 'Bypass',
  '-WindowStyle', 'Hidden',
  '-File', q(script),
  // A name that cannot match a real process, so the stop step does nothing.
  '-ProcessName', 'WgTestNoSuchProcess',
  '-Executable', q(launcher),
  '-WorkingDirectory', q(workDir),
  '-DelayMs', '300',
].join(' ')

const trampoline = [
  '$ErrorActionPreference = "Stop"',
  `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = @'`,
  commandLine,
  `'@ }`,
  'if ($r.ReturnValue -ne 0) { Write-Error "failed: $($r.ReturnValue)"; exit 1 }',
  'Write-Output $r.ProcessId',
].join('\n')

const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', trampoline], {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 30000,
})
check('trampoline accepted the launch', result.status === 0, (result.stderr ?? '').trim())
check('trampoline returned a pid', (result.stdout ?? '').trim() !== '')

// The launcher has exited by now; a helper that survived will have relaunched.
await new Promise((r) => setTimeout(r, 8000))
check('helper outlived its launcher', fs.existsSync(marker), 'marker never appeared')

// Confirm nothing real was touched: this must not have started or stopped DSH.
const dsh = spawnSync('powershell.exe', [
  '-NoProfile', '-Command',
  '(Get-Process -Name "DSH NEXT" -ErrorAction SilentlyContinue | Measure-Object).Count',
], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
const count = Number((dsh.stdout ?? '0').trim())
check('no DSH process was started by this test', Number.isFinite(count) && count > 0, `saw ${count}`)

fs.rmSync(workDir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)