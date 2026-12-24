@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

REM Agent Companion: External Skin Pack Uninstaller
REM Official source: https://github.com/jetdragon111/agent-companion/blob/main/scripts/Uninstall-Skin.bat
REM Removes installed skin folder(s) matching subfolders next to this script from:
REM   %APPDATA%\AgentCompanion\skins\<skin_name>\

set "SKINS_ROOT=%APPDATA%\AgentCompanion\skins"
set "LEGACY_SKINS_ROOT=%APPDATA%\MechaSharkCompanion\skins"
set "REMOVED=0"

for /D %%D in ("%~dp0*") do (
  if exist "%%~fD\*.png" (
    set "SKIN_NAME=%%~nxD"
    set "TARGET=%SKINS_ROOT%\!SKIN_NAME!"
    if exist "!TARGET!" (
      echo [Agent Companion] Removing skin "!SKIN_NAME!"...
      rmdir /S /Q "!TARGET!"
      set /a REMOVED+=1
    )
    set "LEGACY_TARGET=%LEGACY_SKINS_ROOT%\!SKIN_NAME!"
    if exist "!LEGACY_TARGET!" (
      echo [Agent Companion] Removing legacy skin "!SKIN_NAME!"...
      rmdir /S /Q "!LEGACY_TARGET!"
      set /a REMOVED+=1
    )
  )
)

if exist "%SKINS_ROOT%\.active" del /F /Q "%SKINS_ROOT%\.active"
if exist "%LEGACY_SKINS_ROOT%\.active" del /F /Q "%LEGACY_SKINS_ROOT%\.active"

REM Notify running Agent Companion to switch back to standard (local loopback 127.0.0.1 only)
powershell -NoProfile -Command "try { Invoke-RestMethod -Uri 'http://127.0.0.1:8765/api/skins/reload' -Method Post -ContentType 'application/json' -Body '{\"activate\":\"standard\"}' -TimeoutSec 2 | Out-Null } catch {}"

echo.
if "!REMOVED!"=="0" (
  echo [INFO] No matching installed skin was found to remove.
) else (
  echo [OK] Removed !REMOVED! skin pack^(s^) and restored standard.
)
echo.
pause
