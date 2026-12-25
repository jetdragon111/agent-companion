@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

REM Agent Companion: External Skin Pack Installer
REM Official source: https://github.com/jetdragon111/agent-companion/blob/main/scripts/Install-Skin.bat
REM Copies any skin subfolder (containing *.png or *.webp) next to this script into:
REM   %APPDATA%\AgentCompanion\skins\<skin_name>\

set "SKINS_ROOT=%APPDATA%\AgentCompanion\skins"
if not exist "%SKINS_ROOT%" mkdir "%SKINS_ROOT%"

set "INSTALLED=0"
set "LAST_SKIN="

for /D %%D in ("%~dp0*") do (
  set "HAS_IMG=0"
  if exist "%%~fD\*.png" set "HAS_IMG=1"
  if exist "%%~fD\*.webp" set "HAS_IMG=1"
  if "!HAS_IMG!"=="1" (
    set "SKIN_NAME=%%~nxD"
    set "TARGET=%SKINS_ROOT%\!SKIN_NAME!"
    echo [Agent Companion] Installing skin "!SKIN_NAME!"...
    if not exist "!TARGET!" mkdir "!TARGET!"
    if exist "%%~fD\*.png" (
      copy /Y "%%~fD\*.png" "!TARGET!\" >nul
      if errorlevel 1 (
        echo [ERROR] Failed to copy PNG files for "!SKIN_NAME!". Please extract the ZIP first.
        pause
        exit /b 1
      )
    )
    if exist "%%~fD\*.webp" (
      copy /Y "%%~fD\*.webp" "!TARGET!\" >nul
      if errorlevel 1 (
        echo [ERROR] Failed to copy WebP files for "!SKIN_NAME!". Please extract the ZIP first.
        pause
        exit /b 1
      )
    )
    if exist "%%~fD\skin.json" copy /Y "%%~fD\skin.json" "!TARGET!\" >nul
    set /a INSTALLED+=1
    set "LAST_SKIN=!SKIN_NAME!"
  )
)

if "!INSTALLED!"=="0" (
  echo [ERROR] No skin folder containing PNG or WebP files was found next to this script.
  echo         Please extract the entire ZIP archive before running this script.
  pause
  exit /b 1
)

REM Persist active skin marker so the skin activates even if the app is launched later
>"%SKINS_ROOT%\.active" echo !LAST_SKIN!

REM Notify running Agent Companion to reload skins (local loopback 127.0.0.1 only)
powershell -NoProfile -Command "try { Invoke-RestMethod -Uri 'http://127.0.0.1:8765/api/skins/reload' -Method Post -ContentType 'application/json' -Body ('{\"activate\":\"' + $env:LAST_SKIN + '\"}') -TimeoutSec 2 | Out-Null } catch {}"

echo.
echo [OK] Skin "!LAST_SKIN!" installed to:
echo      %SKINS_ROOT%\!LAST_SKIN!
echo.
echo  - If the widget is already running, it switches automatically.
echo  - Right-click System Tray ^> Character Variant (or press H) to switch anytime.
echo.
pause
