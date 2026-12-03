/**
 * Launch-target selection for the restart button.
 *
 * The restart helper normally relaunches DSH's own executable. This module adds
 * an optional override: the user can point the restart at a different file
 * (a launcher script, another build of DSH, or an executable that starts DSH
 * itself). An empty override means "use the previous behaviour", which is what
 * keeps the old path intact for everyone who never touches the setting.
 *
 * Kept separate from `index.js` so the resolution rules can be tested without a
 * Host, a route, or a process launch.
 */
import fs from 'node:fs'
import path from 'node:path'

/** No override: relaunch DSH the way earlier versions did. */
export const EMPTY_LAUNCH = Object.freeze({ executable: '', arguments: '' })

/**
 * Trim a stored or submitted launch setting down to the two fields we keep.
 * Anything non-string becomes an empty string, so a malformed file degrades to
 * the default instead of breaking the plugin.
 * @param input - the value read from disk or from a request body.
 * @returns the normalized setting.
 */
export function normalizeLaunch(input) {
  const executable = typeof input?.executable === 'string' ? input.executable.trim() : ''
  const args = typeof input?.arguments === 'string' ? input.arguments.trim() : ''
  return { executable, arguments: args }
}

/**
 * Read the saved override. A missing or unreadable file means "no override".
 * @param file - absolute path of the JSON file.
 * @returns the normalized setting.
 */
export function readLaunchConfig(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return normalizeLaunch(JSON.parse(raw))
  } catch {
    return { ...EMPTY_LAUNCH }
  }
}

/**
 * Persist the override. The caller has already validated the executable.
 * @param file - absolute path of the JSON file.
 * @param input - the setting to save.
 * @returns the normalized setting that was written.
 */
export function writeLaunchConfig(file, input) {
  const next = normalizeLaunch(input)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

/**
 * Decide whether a submitted executable is usable as a launch target.
 *
 * A bare name such as `wscript.exe` would be resolved against the Host's
 * working directory, which is not where the user expects, so only absolute
 * paths are accepted and the file must exist right now.
 * @param executable - the submitted path.
 * @returns `{ ok: true }` or `{ ok: false, error }`.
 */
export function validateExecutable(executable) {
  const value = String(executable ?? '').trim()
  if (value === '') return { ok: false, error: '未填写可执行文件路径' }
  if (!path.isAbsolute(value)) return { ok: false, error: '请填写完整路径（例如 C:\\Windows\\System32\\wscript.exe）' }
  try {
    if (!fs.statSync(value).isFile()) return { ok: false, error: '该路径不是文件' }
  } catch {
    return { ok: false, error: '文件不存在' }
  }
  return { ok: true }
}

/** Windows Script Host interpreters: without a script they start nothing. */
const SCRIPT_HOSTS = new Set(['wscript.exe', 'cscript.exe'])

/**
 * Validate a full launch setting, not just the file path.
 *
 * `wscript.exe` with no arguments opens the Windows Script Host settings
 * dialog; `cscript.exe` with no arguments prints its usage. Neither starts DSH,
 * and restarting with such a target stops DSH and leaves it stopped — measured
 * on this machine, the panel's restart produced the settings window and no DSH.
 * Reject that combination at save time and mark an already-saved one unusable,
 * so the restart button cannot repeat it.
 * @param input - the executable and arguments being saved or resolved.
 * @returns `{ ok: true }` or `{ ok: false, error }`.
 */
export function validateLaunch(input) {
  const value = normalizeLaunch(input)
  if (value.executable === '') return { ok: true }
  const executable = validateExecutable(value.executable)
  if (!executable.ok) return executable
  const base = path.basename(value.executable).toLowerCase()
  if (SCRIPT_HOSTS.has(base) && value.arguments === '') {
    return {
      ok: false,
      error: `${base} 需要脚本参数：在「启动参数」里填 .vbs 脚本的完整路径，或直接选择 .vbs 文件`,
    }
  }
  return { ok: true }
}

/**
 * Turn the saved override plus the running Host into a concrete launch target.
 *
 * Without an override the target is exactly what the restart helper used
 * before: the Host's own executable, launched from its own directory. With an
 * override, the chosen file is launched in the Host's directory — the same
 * working directory a launcher shortcut uses — because the chosen file is a way
 * to start DSH, not a separate program with its own CWD.
 * @param options - the saved override and the Host defaults.
 * @returns the target passed to the helper.
 */
export function resolveLaunchTarget({ custom, defaultExecutable, defaultWorkingDirectory }) {
  const saved = normalizeLaunch(custom)
  if (saved.executable !== '') {
    return {
      isCustom: true,
      executable: saved.executable,
      arguments: saved.arguments,
      // Launch from the Host's own directory, the way the desktop shortcut for
      // a launcher does (starting in the DSH install directory). The chosen
      // file is a way to start DSH, not a separate program with its own CWD.
      workingDirectory: defaultWorkingDirectory ?? path.dirname(defaultExecutable),
    }
  }
  return {
    isCustom: false,
    executable: defaultExecutable,
    arguments: '',
    workingDirectory: defaultWorkingDirectory ?? path.dirname(defaultExecutable),
  }
}