# Keeps the daemon running: restarts it if it exits. Started by the 'tulu-daemon' task.
$repo = Split-Path -Parent $PSScriptRoot
$logDir = "$env:LOCALAPPDATA\tulu-daemon\logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$delay = 5
while ($true) {
  $started = Get-Date
  & node.exe "$repo\daemon\src\main.ts" --config "$repo\config\services.yaml" *>> "$logDir\daemon-console.log"
  # A daemon that ran for a while gets a quick restart; one that keeps dying backs off up to 5 minutes.
  if (((Get-Date) - $started).TotalMinutes -gt 5) { $delay = 5 } else { $delay = [Math]::Min($delay * 2, 300) }
  Add-Content "$logDir\daemon-console.log" "$(Get-Date -Format o) daemon exited ($LASTEXITCODE), restarting in $delay s"
  Start-Sleep -Seconds $delay
}
