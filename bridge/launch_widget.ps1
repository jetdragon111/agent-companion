<#
.SYNOPSIS
  Launch the Mecha-Shark Antigravity Live2D widget as a compact Always-on-Top desktop window.

.DESCRIPTION
  1. Ensures `bridge/server.py` is running on 127.0.0.1:<Port>.
  2. Launches Microsoft Edge (or Google Chrome) in standalone `--app` mode with compact dimensions.
  3. Pins the widget window Always-on-Top in the bottom-right corner of the screen via Win32 SetWindowPos.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File bridge\launch_widget.ps1
  powershell -ExecutionPolicy Bypass -File bridge\launch_widget.ps1 -Camera face -Fps 30 -WatchLogs
#>

param(
  [int]$Port = 8765,
  [ValidateSet("full", "upper", "face")]
  [string]$Camera = "upper",
  [int]$Width = 360,
  [int]$Height = 460,
  [int]$Fps = 60,
  [switch]$ShowHud,
  [switch]$WatchLogs,
  [switch]$NoTopmost
)

$ErrorActionPreference = "Stop"
$BridgeDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerScript = Join-Path $BridgeDir "server.py"
$HealthUrl = "http://127.0.0.1:$Port/api/health"

function Test-BridgeUp {
  try {
    $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 1
    return ($resp.ok -eq $true)
  } catch {
    return $false
  }
}

# 1. Start bridge/server.py if not already running
if (-not (Test-BridgeUp)) {
  Write-Host "[widget] Starting Mecha-Shark Bridge Server on port $Port..."
  $pyArgs = @("-X", "utf8", "`"$ServerScript`"", "--port", "$Port")
  if ($WatchLogs) { $pyArgs += "--watch-logs" }
  Start-Process -FilePath "python" -ArgumentList ($pyArgs -join " ") -WindowStyle Hidden
  $ready = $false
  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 200
    if (Test-BridgeUp) { $ready = $true; break }
  }
  if (-not $ready) {
    Write-Warning "[widget] Bridge server did not respond on $HealthUrl within 5s. Opening viewer anyway."
  }
} else {
  Write-Host "[widget] Bridge server already running on port $Port."
}

# 2. Locate Edge or Chrome
$browserCandidates = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe"
)
$BrowserExe = $browserCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $BrowserExe) {
  throw "Neither Microsoft Edge nor Google Chrome was found. Open http://127.0.0.1:$Port/viewer/ in your browser manually."
}

# 3. Compute bottom-right desktop position
Add-Type -AssemblyName System.Windows.Forms
$workArea = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$posX = [Math]::Max(20, $workArea.Right - $Width - 20)
$posY = [Math]::Max(20, $workArea.Bottom - $Height - 20)

$hudFlag = if ($ShowHud) { "1" } else { "0" }
$WidgetUrl = "http://127.0.0.1:$Port/viewer/?camera=$Camera&hud=$hudFlag&fps=$Fps"
$ProfileDir = Join-Path $env:TEMP "mecha-shark-widget-profile"

$browserArgs = @(
  "--app=`"$WidgetUrl`"",
  "--user-data-dir=`"$ProfileDir`"",
  "--window-size=$Width,$Height",
  "--window-position=$posX,$posY",
  "--no-first-run",
  "--no-default-browser-check"
) -join " "

Write-Host "[widget] Launching companion window ($Width x $Height at $posX,$posY)..."
$proc = Start-Process -FilePath $BrowserExe -ArgumentList $browserArgs -PassThru

# 4. Pin window Always-on-Top via Win32 API
if (-not $NoTopmost) {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win32TopMost {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_SHOWWINDOW = 0x0040;
}
"@

  $pinned = $false
  $profileNorm = $ProfileDir.ToLowerInvariant()
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 200
    # Strictly match ONLY the isolated browser process launched with our dedicated `--user-data-dir`
    # so we NEVER pin the user's main Chrome/Edge window (e.g. a GitHub tab with "Mecha-Shark" in its title)!
    $widgetPids = @()
    try {
      $widgetPids = @(
        Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($profileNorm) } |
        ForEach-Object { [int]$_.ProcessId }
      )
    } catch {}
    if ($proc -and -not $proc.HasExited) {
      $widgetPids += [int]$proc.Id
    }
    $widgetPids = $widgetPids | Select-Object -Unique

    if ($widgetPids.Count -gt 0) {
      $candidates = Get-Process -Id $widgetPids -ErrorAction SilentlyContinue | Where-Object {
        $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -eq "Agent Companion" -or $_.MainWindowTitle -eq "Mecha-Shark Companion")
      }
      foreach ($win in $candidates) {
        [Win32TopMost]::SetWindowPos(
          $win.MainWindowHandle,
          [Win32TopMost]::HWND_TOPMOST,
          0, 0, 0, 0,
          [Win32TopMost]::SWP_NOMOVE -bor [Win32TopMost]::SWP_NOSIZE -bor [Win32TopMost]::SWP_SHOWWINDOW
        ) | Out-Null
        $pinned = $true
      }
    }
    if ($pinned) { break }
  }
  if ($pinned) {
    Write-Host "[widget] Pinned Always-on-Top! Press H inside the window to toggle HUD."
  } else {
    Write-Host "[widget] Window launched (could not auto-pin HWND; title may still be loading)."
  }
}
