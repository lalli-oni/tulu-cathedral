# Builds and installs the tulu widgets (the Windows 11 widget provider in widgets\TuluWidgets).
# Run in a normal PowerShell as lalli:
#   powershell -ExecutionPolicy Bypass -File scripts\install-widgets.ps1              # build here, then install
#   powershell -ExecutionPolicy Bypass -File scripts\install-widgets.ps1 -Msix x.msix # install a CI-built package
# Then press Win+W, "+" (Add widgets), and pick the tulu widgets.
param([string]$Msix)
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$proj = "$repo\widgets\TuluWidgets\TuluWidgets.csproj"
$runtime = "Microsoft.WindowsAppRuntime.1.8"

# 1. Build, unless a package was given.
if (-not $Msix) {
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  $msbuild = if (Test-Path $vswhere) { & $vswhere -latest -products * -requires Microsoft.Component.MSBuild -find "MSBuild\**\Bin\MSBuild.exe" | Select-Object -First 1 }
  if (-not $msbuild) {
    throw "MSBuild not found. Install Visual Studio 2022 (or its Build Tools) with the '.NET desktop development' workload and the .NET 10 SDK, or download the .msix from the GitHub Actions run and pass -Msix."
  }
  Remove-Item "$repo\widgets\TuluWidgets\AppPackages" -Recurse -Force -ErrorAction SilentlyContinue
  & $msbuild $proj /restore /m /v:minimal /p:Configuration=Release /p:Platform=x64 /p:GenerateAppxPackageOnBuild=true
  if ($LASTEXITCODE -ne 0) { throw "Build failed." }
  $Msix = (Get-ChildItem "$repo\widgets\TuluWidgets\AppPackages" -Recurse -Filter "TuluWidgets_*.msix" | Select-Object -First 1).FullName
  if (-not $Msix) { throw "Build finished but no .msix was found under widgets\TuluWidgets\AppPackages." }
}

# 2. The Windows App SDK runtime it runs on. The build puts it in Dependencies\x64 next to the package.
$deps = @(Get-ChildItem (Join-Path (Split-Path -Parent $Msix) "Dependencies\x64") -Filter *.msix -ErrorAction SilentlyContinue | ForEach-Object FullName)
if (-not (Get-AppxPackage -Name "$runtime*" | Where-Object { $_.Architecture -eq "X64" })) {
  Write-Host "Installing the Windows App SDK 1.8 runtime..."
  if ($deps) { foreach ($d in $deps) { Add-AppxPackage -Path $d } }
  else { winget install --id $runtime -e --accept-source-agreements --accept-package-agreements }
}

# 3. Remove the installed copy. Pinned tulu widgets have to be re-added after this.
$old = Get-AppxPackage -Name "tulu.Widgets"
if ($old) {
  Write-Host "Removing the installed tulu widgets $($old.Version)..."
  Get-Process TuluWidgets -ErrorAction SilentlyContinue | Stop-Process -Force
  Remove-AppxPackage $old.PackageFullName
}

# 4. Unpack and register it in place. Registering an unpacked package skips the signature
#    check (Windows only allows it in Developer Mode), so no certificate is needed.
#    The files stay in %LOCALAPPDATA%\tulu-widgets\package; don't delete that folder.
$dir = Join-Path $env:LOCALAPPDATA "tulu-widgets\package"
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
$zip = Join-Path $env:TEMP "tulu-widgets.zip"
Copy-Item $Msix $zip -Force
Expand-Archive $zip $dir -Force
Remove-Item $zip
Remove-Item -LiteralPath "$dir\AppxSignature.p7s", "$dir\AppxBlockMap.xml", "$dir\[Content_Types].xml" -Force -ErrorAction SilentlyContinue
# A registered (unpacked) package must not use the "unsigned" OID publisher that the .msix has.
$manifest = "$dir\AppxManifest.xml"
(Get-Content -LiteralPath $manifest -Raw) -replace 'Publisher="CN=tulu, OID\.[^"]*"', 'Publisher="CN=tulu"' |
  Set-Content -LiteralPath $manifest -Encoding UTF8
Write-Host "Registering $dir ..."
try {
  Add-AppxPackage -Register "$dir\AppxManifest.xml"
} catch {
  Write-Host "Register failed. Check that Developer Mode is on (Settings > System > For developers)." -ForegroundColor Yellow
  throw
}
Write-Host "Installed. Press Win+W, then '+' (Add widgets), and pick imagegen, The Household Familiar or Tulu's Theater."
Write-Host "Provider log: $env:LOCALAPPDATA\tulu-daemon\logs\widgets.log"
