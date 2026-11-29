# Removes the logon task. Services the daemon started keep running until you stop them.
Stop-ScheduledTask -TaskName "tulu-daemon" -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "tulu-daemon" -Confirm:$false
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like "*daemon\src\main.ts*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Host "Removed tulu-daemon."
