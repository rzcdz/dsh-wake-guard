import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {
  normalizeLaunch,
  readLaunchConfig,
  writeLaunchConfig,
  validateLaunch,
  resolveLaunchTarget,
} from './lib/launch.js'

export const name = 'wake-guard'

// webServer backs the panel's routes; without this declaration the context
// refuses property access at activation.
// `webServer` also owns admission: a route registered through it declares
// `auth: 'required'`, and WebServer asks Connection to admit the request — its
// Host/Origin fence plus browser authentication — before the handler runs. DSH
// 0.2.2-rc.2 removed the `connection.requestRejection()` helper this plugin used
// to call, so the declaration is now the whole fence.
export const inject = ['webServer']

/**
 * Host side of the wake guard.
 *
 * Loading this plugin starts nothing. Activation only registers the routes that
 * back the panel; the helper process starts when the user flips the switch, and
 * stops when they turn it off again.
 *
 * Routes:
 *   GET  /dsh-wake-guard/api/state  -> { running, pid, startedAt, logTail }
 *   POST /dsh-wake-guard/api/start  -> spawn helper, then suspend once after
 *                                      suspendDelaySec
 *   POST /dsh-wake-guard/api/stop   -> kill helper
 *   POST /dsh-wake-guard/api/sleep  -> enter Modern Standby once
 *   POST /dsh-wake-guard/api/power  -> shut down or restart the whole machine
 *   GET  /dsh-wake-guard/api/restart -> capability, including the launch target
 *   POST /dsh-wake-guard/api/restart -> restart DSH
 *   GET  /dsh-wake-guard/api/launch -> saved launch override
 *   POST /dsh-wake-guard/api/launch -> save or clear the launch override
 *   POST /dsh-wake-guard/api/browse -> open the native file picker
 *
 * The single suspend after start is intentional: the helper exists to keep the
 * machine awake, so turning it on should also put the machine to sleep once,
 * letting the user walk away without touching the lid.
 */
export function apply(ctx, config = {}) {
  const graceMinutes = Number(config.graceMinutes ?? 10)
  const suspendDelaySec = Number(config.suspendDelaySec ?? 10)
  const packageDir = path.dirname(fileURLToPath(import.meta.url))
  const script = path.join(packageDir, 'scripts', 'WakeGuard.ps1')
  const logFile = path.join(
    process.env.LOCALAPPDATA || os.tmpdir(),
    'dsh-wake-guard.log',
  )

  // The optional launch override lives beside the log, not in the plugin config,
  // because changing the config restarts the plugin. An empty override means
  // the restart uses the same executable and directory as earlier versions.
  const launchFile = path.join(
    process.env.LOCALAPPDATA || os.tmpdir(),
    'dsh-wake-guard-launch.json',
  )
  const defaultExecutable = process.execPath
  const defaultWorkingDirectory = path.dirname(process.execPath)

  let launchCustom = readLaunchConfig(launchFile)
  let browsePending = false
  let browseChild = null

  const currentLaunch = () =>
    resolveLaunchTarget({
      custom: launchCustom,
      defaultExecutable,
      defaultWorkingDirectory,
    })

  const launchSnapshot = () => {
    const target = currentLaunch()
    return {
      custom: launchCustom,
      defaultExecutable,
      effectiveExecutable: target.executable,
      isCustom: target.isCustom,
    }
  }

  const isWin = process.platform === 'win32'

  let child = null
  let startedAt = null
  let suspendTimer = null
  let suspendState = 'idle' // idle | scheduled | done | skipped

  const log = (message) => ctx.logger?.info?.(`wake-guard: ${message}`)
  const warn = (message) => ctx.logger?.warn?.(`wake-guard: ${message}`)

  const snapshot = () => ({
    running: Boolean(child),
    pid: child?.pid ?? null,
    startedAt: startedAt ? startedAt.toISOString() : null,
    graceMinutes,
    suspendDelaySec,
    suspendState,
    platform: process.platform,
  })

  const readLogTail = () => {
    try {
      if (!fs.existsSync(logFile)) return ''
      const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean)
      return lines.slice(-14).join('\n')
    } catch {
      return ''
    }
  }

  // Put the machine into Modern Standby (S0ix), not hibernation.
  //
  // `SetSuspendState(hibernate: false)` is not a safe way to ask for S0ix on a
  // Modern Standby machine: with hibernation enabled the power manager can take
  // the S4 path instead — the session lands in hiberfil.sys, power is cut, and
  // the next press of the power button shows the firmware logo. S4 is only
  // wakeable by that power button, which defeats the point of standby.
  //
  // The helper script therefore avoids SetSuspendState entirely: it taps the
  // virtual sleep key (VK_SLEEP) and then turns the display off, which is the
  // documented route from an interactive session into S0ix.
  const suspendScript = path.join(packageDir, 'scripts', 'Suspend-Standby.ps1')

  /**
   * Ask the machine to enter Modern Standby.
   * @returns whether the helper was started.
   */
  const suspendOnce = () => {
    if (!fs.existsSync(suspendScript)) {
      warn(`suspend script missing: ${suspendScript}`)
      return false
    }
    try {
      const ps = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-File',
          suspendScript,
        ],
        { stdio: 'ignore', windowsHide: true },
      )
      ps.on('error', (err) => warn(`suspend helper failed: ${err.message}`))
      log('suspend requested (Modern Standby path)')
      return true
    } catch (err) {
      warn(`suspend threw: ${err?.message ?? err}`)
      return false
    }
  }

  const clearSuspend = () => {
    if (suspendTimer) {
      clearTimeout(suspendTimer)
      suspendTimer = null
    }
  }

  const start = () => {
    if (!isWin) return { ok: false, error: '仅支持 Windows' }
    if (child) return { ok: true, already: true, ...snapshot() }

    child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        script,
        '-GraceMinutes',
        String(graceMinutes),
        '-LogFile',
        logFile,
      ],
      { stdio: 'ignore', windowsHide: true },
    )

    startedAt = new Date()
    log(`helper started pid=${child.pid}`)

    child.on('exit', (code) => {
      log(`helper exited code=${code}`)
      child = null
      startedAt = null
    })
    child.on('error', (err) => {
      warn(`helper spawn error: ${err.message}`)
      child = null
      startedAt = null
    })

    // Schedule the one-time suspend.
    clearSuspend()
    suspendState = 'scheduled'
    suspendTimer = setTimeout(() => {
      suspendTimer = null
      if (!child) {
        suspendState = 'skipped'
        return
      }
      suspendState = 'done'
      suspendOnce()
    }, Math.max(1, suspendDelaySec) * 1000)

    return { ok: true, ...snapshot() }
  }

  const stop = () => {
    clearSuspend()
    if (child) {
      try {
        child.kill()
      } catch {
        // already gone
      }
      log('helper stopped')
      child = null
      startedAt = null
    }
    suspendState = 'idle'
    return { ok: true, ...snapshot() }
  }

  // ---------------------------------------------------------------------
  // Powering the whole machine off
  //
  // Shutdown and restart are Windows' own actions, so the helper only hands the
  // request to `shutdown.exe` and exits. Windows carries it out afterwards,
  // which is what makes this survive the exit of the process that asked for it.
  // ---------------------------------------------------------------------

  const powerScript = path.join(packageDir, 'scripts', 'Power-PC.ps1')

  /** What the panel may ask for; anything else is refused by the route. */
  const POWER_ACTIONS = new Set(['shutdown', 'restart'])

  /**
   * Ask Windows to shut down or restart the machine.
   *
   * `-Force` is passed because the panel is used when nobody is at the machine:
   * a program that refuses to close would otherwise hold the request behind a
   * prompt no one can answer. The helper logs the outcome to the usual log.
   * @param action - `'shutdown'` or `'restart'`, already validated.
   */
  const powerRequest = (action) => {
    if (!fs.existsSync(powerScript)) throw new Error('电源脚本不存在')
    const ps = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        powerScript,
        '-Action',
        action,
        '-LogFile',
        logFile,
        '-Force',
      ],
      { stdio: 'ignore', windowsHide: true },
    )
    ps.on('error', (err) => warn(`${action} helper failed: ${err.message}`))
    // The machine is going down, so this helper must not keep DSH's event loop
    // alive if the request is refused and Windows stays up.
    ps.unref?.()
    log(`${action} requested`)
  }

  // ---------------------------------------------------------------------
  // Restarting DSH
  //
  // The Host runs inside the Electron main process, so the app can relaunch
  // itself the way DSH's own updater does. A Host that cannot reach Electron
  // falls back to a PowerShell helper that must outlive the process it
  // replaces, so it is created by the WMI service rather than as our child.
  // ---------------------------------------------------------------------

  /** How long the HTTP reply is given to flush before the process goes away. */
  const RESTART_FLUSH_MS = 600

  const restartScript = path.join(packageDir, 'scripts', 'Restart-DSH.ps1')

  /**
   * The Electron app object, when this Host is the Electron main process.
   * @returns the app, or null when this Host is a plain Node process.
   */
  const electronApp = () => {
    if (process.versions.electron === undefined) return null
    try {
      const require = createRequire(import.meta.url)
      const electron = require('electron')
      const app = electron?.app
      if (app === undefined || app === null) return null
      if (typeof app.relaunch !== 'function' || typeof app.exit !== 'function') return null
      return app
    } catch {
      return null
    }
  }

  const restartCapability = () => {
    const app = electronApp()
    const target = currentLaunch()
    // A saved setting can be invalid even though the save route rejects new
    // ones — for example a wscript target saved by an earlier version. An
    // invalid target is reported and disables restart rather than stopping DSH
    // and starting something that does not bring it back.
    const launchCheck = target.isCustom ? validateLaunch(launchCustom) : { ok: true }
    const launchProblem = launchCheck.ok ? null : launchCheck.error
    const helperReady =
      isWin &&
      fs.existsSync(restartScript) &&
      launchCheck.ok &&
      (!target.isCustom || fs.existsSync(target.executable))
    // A custom target always needs the helper: Electron's `app.relaunch()` can
    // only start this application, not a file the user picked.
    const method = target.isCustom
      ? 'helper'
      : app !== null
        ? 'electron'
        : fs.existsSync(restartScript)
          ? 'helper'
          : 'unavailable'
    return {
      available: target.isCustom ? helperReady : (app !== null || helperReady),
      method,
      platform: process.platform,
      executable: defaultExecutable,
      helper: fs.existsSync(restartScript),
      launch: launchSnapshot(),
      launchProblem,
    }
  }

  /**
   * Launch the restart helper outside this process tree.
   *
   * Measured on Windows, in the order they were tried:
   *
   * 1. `spawn(powershell, ..., { detached: true })` — the child is created,
   *    reports exit 0, and never runs the script. 0 of 20 probes wrote their
   *    marker. A restart built on it reports success and changes nothing.
   * 2. `spawn(cmd.exe, ['/c','start','/b','','powershell.exe', ...args])` — it
   *    runs while the launcher is alive, but dies with it: the child is still a
   *    descendant, and a console-hosted grandchild stalls when the console goes
   *    away. The restart helper must outlive the DSH process, so this is out.
   * 3. WMI's `Win32_Process.Create` — the new process is created by the WMI
   *    service, so it is not our child, survives our exit, and gets no console
   *    to stall on. This is the only form that has actually restarted DSH.
   *
   * The script path and executable can contain spaces and are passed as a
   * single quoted string, which is what PowerShell's own parser expects here.
   * @param target - the executable, arguments, and working directory to launch.
   * @returns the new process id.
   */
  const spawnRestartHelper = (target = currentLaunch()) => {
    // Checked here as well as in the route: the file can disappear between
    // saving the setting and pressing restart.
    if (!fs.existsSync(target.executable)) {
      throw new Error(`启动文件不存在：${target.executable}`)
    }
    const quoteless = (value) => `"${value}"`
    const parts = [
      'powershell.exe',
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden',
      '-File', quoteless(restartScript),
      '-Executable', quoteless(target.executable),
      '-WorkingDirectory', quoteless(target.workingDirectory),
      '-DelayMs', String(RESTART_FLUSH_MS),
    ]
    if (target.arguments !== '') {
      // Base64, not a quoted string: an argument string can itself contain
      // double quotes (`//B "C:\My Scripts\launch.vbs"`), and embedding those
      // in this command line breaks PowerShell's parameter binding — measured:
      // the helper process starts and exits without running the script. Base64
      // is ASCII with no quotes or spaces, so it always survives.
      parts.push(
        '-ArgumentsBase64',
        quoteless(Buffer.from(target.arguments, 'utf8').toString('base64')),
      )
    }
    const commandLine = parts.join(' ')
    const script = [
      '$ErrorActionPreference = "Stop"',
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = @'`,
      commandLine,
      `'@ }`,
      'if ($r.ReturnValue -ne 0) { Write-Error "Win32_Process.Create failed: $($r.ReturnValue)"; exit 1 }',
      'Write-Output $r.ProcessId',
    ].join('\n')
    // Run the trampoline synchronously: it only creates the helper, so it
    // finishes in well under a second and cannot keep us alive.
    const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
    })
    if (result.error) throw result.error
    const pid = (result.stdout ?? '').trim()
    if (result.status !== 0) {
      throw new Error(result.stderr?.trim() || `helper launch failed (status ${result.status})`)
    }
    return pid === '' ? null : Number(pid)
  }

  /**
   * Restart DSH.
   *
   * The reply has to reach the browser before the process dies, so the actual
   * relaunch is deferred by one flush window.
   * @returns what was scheduled.
   */
  const restart = () => {
    const target = currentLaunch()
    // A custom target cannot go through `app.relaunch()`, because that only
    // starts this application — not the file the user picked.
    if (!target.isCustom) {
      const app = electronApp()
      if (app !== null) {
        setTimeout(() => {
          try {
            app.relaunch()
            app.exit(0)
          } catch (error) {
            warn(`relaunch failed, falling back to the helper: ${error?.message ?? error}`)
            try {
              spawnRestartHelper(target)
            } catch (helperError) {
              warn(`restart helper unavailable: ${String(helperError)}`)
            }
          }
        }, RESTART_FLUSH_MS)
        log('restart scheduled through Electron')
        return { ok: true, method: 'electron' }
      }
    }
    // Fail loudly when the helper cannot be started: a restart that quietly
    // does nothing is worse than an error the panel can show.
    const pid = spawnRestartHelper(target)
    log(`restart helper started, pid=${pid ?? 'unknown'}, exe=${target.executable}`)
    return { ok: true, method: 'helper', executable: target.executable, helperPid: pid }
  }

  // Plugin unload must not leave a helper or a pending timer behind.
  ctx.effect(() => () => stop())

  const sendJson = (res, code, body) => {
    try {
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    } catch {
      // response already closed
    }
  }

  /**
   * Read a small JSON request body.
   *
   * The launch setting is a path and a short argument string, so a 64 KiB cap
   * is generous and keeps a stray upload from being buffered.
   * @param req - the incoming request.
   * @param limit - the largest body accepted, in bytes.
   * @returns `{ value }` or `{ error }`.
   */
  const readJsonBody = (req, limit = 64 * 1024) =>
    new Promise((resolve) => {
      let size = 0
      let settled = false
      const chunks = []
      const finish = (value) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      req.on('data', (chunk) => {
        if (settled) return
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        size += buffer.length
        if (size > limit) {
          finish({ error: '请求体过大' })
          try {
            req.destroy?.()
          } catch {
            // already closed
          }
          return
        }
        chunks.push(buffer)
      })
      req.on('end', () => {
        if (settled) return
        if (size === 0) {
          finish({ value: {} })
          return
        }
        try {
          finish({ value: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        } catch {
          finish({ error: '请求体不是合法 JSON' })
        }
      })
      req.on('error', () => finish({ error: '读取请求失败' }))
    })

  const pickScript = path.join(packageDir, 'scripts', 'Pick-Executable.ps1')
  const pickTitle = '选择启动 DSH 的可执行文件'

  /**
   * Show the Windows file picker and wait for a choice.
   *
   * The dialog belongs to a separate PowerShell process, so the HTTP reply
   * cannot be written until the user closes it. A cancel is a normal outcome:
   * the script prints nothing and exits 0.
   * @returns `{ ok, path }`, `{ ok, canceled: true }`, or `{ ok: false, error }`.
   */
  const pickExecutable = () =>
    new Promise((resolve) => {
      if (!isWin) {
        resolve({ ok: false, error: '仅支持 Windows' })
        return
      }
      if (!fs.existsSync(pickScript)) {
        resolve({ ok: false, error: '选择窗口脚本不存在' })
        return
      }
      let child
      try {
        child = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-STA',
            '-ExecutionPolicy',
            'Bypass',
            '-WindowStyle',
            'Hidden',
            '-File',
            pickScript,
            '-Title',
            pickTitle,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
        )
        browseChild = child
      } catch (error) {
        resolve({ ok: false, error: String(error?.message ?? error) })
        return
      }

      let stdout = ''
      let stderr = ''
      let settled = false
      let timer = null
      const finish = (value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (browseChild === child) browseChild = null
        resolve(value)
      }
      timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // already gone
        }
        finish({ ok: false, error: '选择窗口等待超时（180 秒）' })
      }, 180_000)

      child.stdout?.on('data', (chunk) => {
        if (stdout.length < 8192) stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < 8192) stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => finish({ ok: false, error: String(error?.message ?? error) }))
      child.on('exit', (code) => {
        if (code !== 0) {
          finish({ ok: false, error: stderr.trim() || `选择窗口退出码 ${code}` })
          return
        }
        const chosen = stdout.trim()
        finish(chosen === '' ? { ok: true, canceled: true } : { ok: true, path: chosen })
      })
    })

  /**
   * Enforce the wire contract on writes.
   *
   * Trust belongs to the Host, not to this plugin: every route below registers
   * with `auth: 'required'`, so WebServer runs Connection's Host/Origin checks
   * and browser authentication before the handler is reached — that is what
   * defends these routes against DNS rebinding, cross-site calls, and
   * unauthenticated callers. It matters more here than in most plugins: this one
   * can suspend the machine, restart DSH, and toggle a helper process, so the
   * fence is declared on every route and never relaxed to `anonymous`.
   *
   * The write routes additionally require an `application/json` body: a browser
   * cannot send that cross-origin without a preflight these handlers do not
   * answer, so a simple request never reaches the action.
   * @param req - the incoming request.
   * @param res - the response, written when refused.
   * @param mutating - whether the route changes state or the machine.
   * @returns whether the request was refused.
   */
  const refused = (req, res, mutating) => {
    if (mutating) {
      const headers = req.headers ?? {}
      const contentType = String(headers['content-type'] ?? '')
      if (!contentType.toLowerCase().includes('application/json')) {
        sendJson(res, 403, { ok: false, error: '写操作需要 application/json' })
        return true
      }
    }
    return false
  }

  ctx.effect(() => {
    const disposers = []

    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-wake-guard/api/sleep',
        // Admission is the fence: WebServer refuses the request before this
        // handler unless Connection admits it as the owner.
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' })
            return
          }
          if (refused(req, res, true)) return
          if (!isWin) {
            sendJson(res, 501, { ok: false, error: '仅支持 Windows' })
            return
          }
          // The reply must reach the browser before the machine suspends, so
          // the answer is written first and the helper starts on the next tick.
          clearSuspend()
          suspendState = 'done'
          if (!fs.existsSync(suspendScript)) {
            sendJson(res, 501, { ok: false, error: '睡眠脚本不存在' })
            return
          }
          sendJson(res, 200, { ok: true, method: 's0ix', note: '正在进入 S0 低电量待机' })
          setTimeout(() => {
            try {
              suspendOnce()
            } catch (error) {
              warn(`sleep request failed: ${error?.message ?? error}`)
            }
          }, 350)
        },
      }),
    )

    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-wake-guard/api/power',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' })
            return
          }
          // Powering the machine down ends every session on it, so the fence and
          // the JSON-only rule both apply before the action is even read.
          if (refused(req, res, true)) return
          if (!isWin) {
            sendJson(res, 501, { ok: false, error: '仅支持 Windows' })
            return
          }
          const parsed = await readJsonBody(req)
          if (parsed.error) {
            sendJson(res, 400, { ok: false, error: parsed.error })
            return
          }
          const action = String(parsed.value?.action ?? '')
          if (!POWER_ACTIONS.has(action)) {
            sendJson(res, 400, { ok: false, error: 'action 只能是 shutdown 或 restart' })
            return
          }
          if (!fs.existsSync(powerScript)) {
            sendJson(res, 501, { ok: false, error: '电源脚本不存在' })
            return
          }
          // The reply has to reach the browser before Windows takes the machine
          // down, so it is written first and the helper starts on the next tick.
          sendJson(res, 200, {
            ok: true,
            action,
            note: action === 'shutdown' ? '正在关机' : '正在重启',
          })
          setTimeout(() => {
            try {
              powerRequest(action)
            } catch (error) {
              warn(`${action} request failed: ${error?.message ?? error}`)
            }
          }, 350)
        },
      }),
    )

    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-wake-guard/api/state',
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(res, 405, { ok: false, error: 'use GET' })
            return
          }
          if (refused(req, res, false)) return
          sendJson(res, 200, { ok: true, ...snapshot(), logTail: readLogTail() })
        },
      }),
    )

    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-wake-guard/api/start',
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' })
            return
          }
          if (refused(req, res, true)) return
          sendJson(res, 200, start())
        },
      }),
    )

    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-wake-guard/api/stop',
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' })
            return
          }
          if (refused(req, res, true)) return
          sendJson(res, 200, stop())
        },
      }),
    )

    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-wake-guard/api/restart',
        auth: 'required',
        handler: (req, res) => {
          if (req.method === 'GET' || req.method === 'HEAD') {
            if (refused(req, res, false)) return
            sendJson(res, 200, { ok: true, ...restartCapability() })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use GET or POST' })
            return
          }
          // Restarting DSH ends every running session, so the fence and the
          // JSON requirement both apply before the capability is even read.
          if (refused(req, res, true)) return
          const capability = restartCapability()
          if (!capability.available) {
            const launch = capability.launch
            const error =
              capability.launchProblem ||
              (launch && launch.isCustom && !fs.existsSync(launch.custom.executable)
                ? `启动文件不存在：${launch.custom.executable}`
                : '当前环境无法重启 DSH')
            sendJson(res, 501, { ok: false, error, ...capability })
            return
          }
          try {
            sendJson(res, 200, { ok: true, ...restart() })
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }),
    )

    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-wake-guard/api/launch',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method === 'GET' || req.method === 'HEAD') {
            if (refused(req, res, false)) return
            sendJson(res, 200, { ok: true, ...launchSnapshot() })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use GET or POST' })
            return
          }
          if (refused(req, res, true)) return
          try {
            const parsed = await readJsonBody(req)
            if (parsed.error) {
              sendJson(res, 400, { ok: false, error: parsed.error })
              return
            }
            const body = parsed.value ?? {}
            // An absent field is a malformed request, not "clear it": clearing
            // must be an explicit empty string so a truncated body cannot wipe
            // a working setting.
            if (!Object.prototype.hasOwnProperty.call(body, 'executable')) {
              sendJson(res, 400, { ok: false, error: '缺少 executable 字段' })
              return
            }
            const next = normalizeLaunch(body)
            if (next.executable !== '') {
              const valid = validateLaunch(next)
              if (!valid.ok) {
                sendJson(res, 400, { ok: false, error: valid.error })
                return
              }
            }
            launchCustom = writeLaunchConfig(launchFile, next)
            sendJson(res, 200, { ok: true, ...launchSnapshot() })
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }),
    )

    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-wake-guard/api/browse',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' })
            return
          }
          // Opening a file dialog is not a mutation, but it is an action only
          // the page should trigger, so it goes through the same fence and the
          // same JSON-only rule as the other POSTs.
          if (refused(req, res, true)) return
          if (browsePending) {
            sendJson(res, 409, { ok: false, error: '已经有一个选择窗口在等待' })
            return
          }
          browsePending = true
          try {
            const picked = await pickExecutable()
            if (!picked.ok) {
              sendJson(res, 500, picked)
              return
            }
            sendJson(res, 200, picked)
          } finally {
            browsePending = false
          }
        },
      }),
    )

    return () => {
      // A dialog still open when the plugin unloads would otherwise wait for
      // its own timeout; close it with the rest of the plugin.
      try {
        browseChild?.kill()
      } catch {
        // already gone
      }
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // already disposed
        }
      }
    }
  })
}
