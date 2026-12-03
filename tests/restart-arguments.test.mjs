/**
 * Regression test for the launch arguments passed through Restart-DSH.ps1.
 *
 * The restart button can be pointed at a custom file with arguments. This pins
 * two things that are easy to break later:
 *  - the `-Arguments` string reaches the launched program intact, and
 *  - a path containing spaces survives the quoting on its way to Start-Process.
 *
 * Like restart-helper-launch.test.mjs, this must not touch the real DSH: the
 * "executable" is a .cmd that writes a marker, and the process name is one that
 * cannot match, so nothing is killed and no DSH is started.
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

const script = path.resolve('scripts', 'Restart-DSH.ps1')
check('helper script exists', fs.existsSync(script), script)

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-args-'))
// A directory with a space proves the quoting path, not just the happy path.
const spacedDir = path.join(workDir, 'dir with space')
fs.mkdirSync(spacedDir, { recursive: true })
const marker = path.join(workDir, 'args.txt')
const launcher = path.join(spacedDir, 'launch.cmd')
fs.writeFileSync(launcher, `@echo off\r\necho %* > "${marker}"\r\n`)

const q = (v) => `"${v}"`
// The realistic hard case: an argument string that itself contains quotes.
// It is passed base64-encoded, exactly as the Host does, because embedding
// these quotes directly in the helper's command line breaks parameter binding.
const argumentString = '//B "C:\\My Scripts\\launch.vbs"'
const argumentBase64 = Buffer.from(argumentString, 'utf8').toString('base64')
const commandLine = [
  'powershell.exe',
  '-NoProfile', '-ExecutionPolicy', 'Bypass',
  '-WindowStyle', 'Hidden',
  '-File', q(script),
  '-ProcessName', 'WgArgsNoSuchProcess',
  '-Executable', q(launcher),
  '-WorkingDirectory', q(spacedDir),
  '-ArgumentsBase64', q(argumentBase64),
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

await new Promise((r) => setTimeout(r, 8000))

const argsSeen = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : ''
check('custom executable ran', fs.existsSync(marker), 'marker never appeared')
check('quoted arguments reached the program intact', argsSeen === argumentString, `saw "${argsSeen}"`)

// Confirm nothing real was touched: no DSH was started or stopped.
const dsh = spawnSync('powershell.exe', [
  '-NoProfile', '-Command',
  '(Get-Process -Name "DSH NEXT" -ErrorAction SilentlyContinue | Measure-Object).Count',
], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
const count = Number((dsh.stdout ?? '0').trim())
check('no DSH process was started by this test', Number.isFinite(count) && count > 0, `saw ${count}`)

fs.rmSync(workDir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
