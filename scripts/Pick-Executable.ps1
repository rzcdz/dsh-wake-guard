# Pick-Executable.ps1
#
# Shows the Windows file picker and prints the chosen absolute path on stdout.
# Cancel prints nothing and exits 0, which the Host turns into `canceled: true`.
#
# The picker is owned by an invisible top-most form. Without an owner the dialog
# can open behind the browser, which looks like the button did nothing; being
# top-most is what puts it in front of the DSH window.
#
# Keep this file ASCII-only. Windows PowerShell 5.1 reads a .ps1 without a BOM
# using the system ANSI code page, so a UTF-8 Chinese default here would be
# mojibake before the script even runs. The Host passes the localized title as
# an argument instead, and the selected path is written as UTF-8.
param(
    [string]$Title = 'Select the executable to launch DSH',
    [string]$Filter = 'Executables (*.exe;*.bat;*.cmd;*.com)|*.exe;*.bat;*.cmd;*.com|All files (*.*)|*.*'
)

$ErrorActionPreference = 'Stop'
# Node reads this pipe as UTF-8; without this, a path containing Chinese would
# come back in the ANSI code page and be unusable.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms | Out-Null
Add-Type -AssemblyName System.Drawing | Out-Null

$owner = New-Object System.Windows.Forms.Form
$owner.Text = $Title
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Opacity = 0
$owner.Show()

try {
    $dialog = New-Object System.Windows.Forms.OpenFileDialog
    $dialog.Title = $Title
    $dialog.Filter = $Filter
    $dialog.CheckFileExists = $true
    $dialog.Multiselect = $false
    $dialog.RestoreDirectory = $false

    $result = $dialog.ShowDialog($owner)
    if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::Out.Write($dialog.FileName)
        [Console]::Out.Flush()
    }
} finally {
    $owner.Close()
    $owner.Dispose()
}