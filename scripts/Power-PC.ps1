# Power-PC.ps1
#
# Shut down or restart the machine on request, so a click in the remote panel can
# do what the Start menu does.
#
# `shutdown.exe` is used rather than ExitWindowsEx or InitiateSystemShutdown: it
# is the documented shutdown path, so the file system is flushed and services
# stop in order. The call returns as soon as Windows accepts the request; the
# work itself is carried out by Windows afterwards, which is why handing the
# request over is enough even though the process that asked for it (DSH) is
# about to disappear.
#
# The Host passes -Force. The panel exists for a machine nobody is sitting at,
# so a program that refuses to close would otherwise park the request behind a
# prompt no one can answer. Forcing still flushes dirty file buffers; only
# unsaved application state is lost. Run this script without -Force to get the
# ordinary, prompt-respecting path.

param(
    [ValidateSet('shutdown', 'restart')][string]$Action = 'shutdown',
    [string]$LogFile = "$env:LOCALAPPDATA\dsh-wake-guard.log",
    # Seconds Windows waits before acting. 0 means immediately.
    [int]$DelaySec = 0,
    [switch]$Force
)

function Write-Log([string]$message) {
    $line = "{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
    try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch { }
}

$tool = Join-Path $env:SystemRoot 'System32\shutdown.exe'
if (-not (Test-Path -LiteralPath $tool)) {
    Write-Log 'power request: abort, shutdown.exe not found'
    exit 1
}

# /s = shut down (power off), /r = restart, /t = seconds to wait, /f = close
# programs that refuse to exit, /d = record the reason as planned in the event
# log, so the shutdown is not later mistaken for a power loss.
$flag = if ($Action -eq 'restart') { '/r' } else { '/s' }
$delay = [Math]::Max(0, $DelaySec)
$shutdownArgs = @($flag, '/t', [string]$delay)
if ($Force) { $shutdownArgs += '/f' }
$shutdownArgs += @('/d', 'p:0:0')

Write-Log ("power request: {0} delay={1}s force={2}" -f $Action, $delay, $Force.IsPresent)

try {
    $output = & $tool @shutdownArgs 2>&1
    $code = $LASTEXITCODE
    foreach ($line in @($output)) {
        if ($null -ne $line -and "$line".Trim() -ne '') {
            Write-Log ("  shutdown.exe: " + "$line".Trim())
        }
    }
    Write-Log ("  shutdown.exe exit code {0}" -f $code)
    exit ([int]$code)
} catch {
    Write-Log ("  shutdown.exe failed: " + $_.Exception.Message)
    exit 1
}