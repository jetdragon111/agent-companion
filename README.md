# Mecha-Shark Companion

Desktop companion overlay for Windows built with WebGL2 and Tauri v2. Works standalone as an interactive desktop widget, and optionally reacts to Antigravity agent states (`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`).

## Download

Grab the latest build from [Releases](../../releases):
- **Installer (`.exe` / `.msi`)**: Per-user Windows install (no admin required).
- **Portable (`.zip`)**: Extract anywhere and run `Mecha-Shark-Companion.exe`.

Requires Windows 10/11 with WebView2 (already included on most systems).

> **Note:** Unsigned open-source build. If Windows SmartScreen pops up on first launch, click **More info > Run anyway**, or build from source below.

## Controls

- **Click / drag on character**: Poke, rub, or pet.
- **Pan & zoom viewpoint**: `Right-Drag`, `Middle-Drag`, `Ctrl + Drag`, or HUD **Pan View** to pan inside the window; `Scroll` to zoom (`Reset` snaps back to the active preset; custom view is remembered).
- **Move & resize window**: `Shift + Drag` or `Alt + Drag` to move; toggle **Unlock Move & Resize** (system tray or HUD) to drag window edges/corners, or use the bottom-right corner grip while the HUD is open.
- **Transparent background**: Clicks pass through to windows underneath.
- **HUD**: Press `H` (or use the system tray) to open/close controls. Advanced panels (**Backdrop & Performance**, **Companion Tests**, **Manual Rig Overrides** including **Suit Soften** / **Suit Pattern**) start collapsed and expand on click. Keys `1`-`9` preview states (`idle` auto-transitions to `drowsy` after 5 minutes and `sleeping` after 10 minutes).
- **System Tray**: Switch skins/variants, camera framing (`Full` / `Upper` / `Face`), SFX (`Mute` / `Alerts` / `All`), FPS (`30` / `60`), **Unlock Move & Resize**, **Show on All Desktops**, **Reset Position & Size**, **Start with Windows**, and **Antigravity Global Hook**.

## Custom Skins

You can swap layer PNGs without rebuilding the app:

1. Right-click the tray icon > **Character Variant** > **Open Skins Folder...** (opens `%APPDATA%\MechaSharkCompanion\skins\`; portable builds also check `./skins/` next to the `.exe`).
2. Copy a folder containing `1752x2336` RGBA override PNGs (for example `skins/my-skin/torso_base.png`, plus an optional `skin.json` like `{"label": "my-skin"}`). Keep transparent alpha when editing PNGs.
3. Running instances detect changes automatically via OS-native folder watching, or click **Reload Skins** in the tray or HUD (`↻`).

For one-click skin packs, [scripts/Install-Skin.bat](scripts/Install-Skin.bat) and [scripts/Uninstall-Skin.bat](scripts/Uninstall-Skin.bat) simply copy/delete PNG folders inside `%APPDATA%\MechaSharkCompanion\skins\` and ping `http://127.0.0.1:8765/api/skins/reload`.

## Antigravity Integration (Optional)

Right-click the tray icon and enable **Antigravity Global Hook**. This adds an entry to `~/.gemini/config/hooks.json` (backing up the existing file to `hooks.json.bak`) that invokes `Mecha-Shark-Companion.exe --hook` with no Python dependency.

While an Antigravity turn is active, a read-only Windows UI Automation watcher detects live response streaming (`responding` with incremental speech bubbles) and permission/choice prompts (`waiting`), remaining completely dormant during `idle`.

A local HTTP/SSE API is also exposed on `http://127.0.0.1:8765` (`/api/health`, `/api/state`, `/api/events`).

## Build from Source

Prerequisites: Windows 10/11, Visual Studio Build Tools (C++), Rust (stable MSVC), Node.js 20+.

```powershell
# Tauri v2 (WebView2 + installers)
npm install
npm run build

# Pure-Rust wgpu native overlay (single process, zero WebView2)
node scripts/stage_frontend.mjs
cargo build --release --manifest-path native/Cargo.toml
```

Browser-only dev fallback (Python 3):

```powershell
python -X utf8 bridge/server.py --port 8765
# http://127.0.0.1:8765/viewer/
```

## License

- **Code** (`viewer/`, `src-tauri/src/`, `native/`, `bridge/`, `scripts/`): [MIT](LICENSE)
- **Artwork & Icons** (`assets/`, `src-tauri/icons/`): [CC BY-NC-SA 4.0](LICENSE-ASSETS)

See [CREDITS.md](CREDITS.md) for details.
