param(
  [string]$HermesHome = $(if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:LOCALAPPDATA "hermes" })
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$PluginDst = Join-Path $HermesHome "plugins\usage-meter"
$UiDst = Join-Path $HermesHome "desktop-plugins\usage-meter"

New-Item -ItemType Directory -Force -Path $PluginDst | Out-Null
New-Item -ItemType Directory -Force -Path $UiDst | Out-Null

Copy-Item -Path (Join-Path $RepoRoot "plugin\*") -Destination $PluginDst -Recurse -Force
Copy-Item -Path (Join-Path $RepoRoot "desktop-plugin\plugin.js") -Destination (Join-Path $UiDst "plugin.js") -Force

Write-Host "Installed backend plugin to: $PluginDst"
Write-Host "Installed desktop UI plugin to: $UiDst"
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Enable the backend plugin on your default profile:"
Write-Host "       hermes plugins enable usage-meter"
Write-Host "  2. If Hermes Desktop launches under another profile <p>, also add 'usage-meter' to that profile's plugins.enabled."
Write-Host "     (Tip: check logs/desktop.log for 'active key=<profile>')"
