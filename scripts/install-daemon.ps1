# Installs the tulu daemon as a Task Scheduler task that starts when you log in.
# Run in a normal (not admin) PowerShell, signed in as the account that owns the services (lalli):
#   powershell -ExecutionPolicy Bypass -File scripts\install-daemon.ps1
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$taskName = "tulu-daemon"

$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "node.exe not found on PATH. Install Node 22.18+ (tulu has Node 24)." }
$version = (& $node --version).TrimStart("v").Split(".")
if ([int]$version[0] -lt 22 -or ([int]$version[0] -eq 22 -and [int]$version[1] -lt 18)) {
  throw "Node $($version -join '.') is too old: the daemon needs 22.18+ to run TypeScript directly."
}

Write-Host "Installing dependencies..."
Push-Location "$repo\daemon"
try { npm ci --omit=dev } finally { Pop-Location }

$runner = "$repo\scripts\run-daemon.ps1"
$action = New-ScheduledTaskAction -Execute "conhost.exe" `
  -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$runner`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
  -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Description "tulu daemon: starts, stops and watches tulu's services" -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Host "Installed and started '$taskName'. Check it with: node $repo\daemon\src\cli.ts"
Write-Host "Logs: $env:LOCALAPPDATA\tulu-daemon\logs"
