![Mecha-Shark Companion](assets/cover.png)

<p align="center">
  <b>English</b> | <a href="README.ko.md">한국어</a>
</p>

Interactive 2.5D desktop companion overlay for Windows. Runs standalone with transparent click-through, and optionally reacts to Antigravity agent states (`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`).

## Download

Get the latest Windows build from [Releases](../../releases):

- **`Mecha-Shark-Companion-windows-x64-recommended.zip` (Recommended)**: Tauri v2 + WebView2 build. Most stable, actively developed primary build across Windows 10/11 GPUs and VMs. Extract and run `Mecha-Shark-Companion.exe`.
- **`Mecha-Shark-Companion-windows-x64-native-experimental.zip` (Experimental)**: Pure-Rust (`wgpu` / DirectX 12) single-process build without WebView2. Frozen experimental build at v1.2.2 (does not include v1.3.0 ambient rim lighting, audio reactivity, or rigging upgrades; may have GPU driver, DPI, or input quirks).

> Unsigned open-source build. If Windows SmartScreen appears on first launch, click **More info > Run anyway**, or build from source below.

## Controls

| Action | Control |
|---|---|
| Poke, rub, or pet | `Click` / `Drag` on character |
| Pan viewpoint | `Right-Drag`, `Middle-Drag`, `Ctrl + Drag`, or HUD **Pan View** |
| Zoom viewpoint | `Scroll` (`Reset` restores preset) |
| Move / resize window | `Shift + Drag` or `Alt + Drag`; toggle HUD **Move / Resize Window** (or tray **Unlock Move & Resize**) for edge handles |
| Shortcuts | `H` toggle HUD, `1`-`9` preview states, `Esc` lock move/pan |

Transparent background clicks pass through to underlying windows. Use the HUD gear icon (`⚙`) or the system tray to switch characters (`Mecha-Shark` / `Quasar`), language (`EN` / `한국어`), skins, camera presets, SFX, FPS cap, ambient rim lighting, system audio reactivity, and virtual desktop visibility.

## Custom Skins

Swap character layers without rebuilding:

1. Right-click the tray icon > **Character Variant** > **Open Skins Folder...** (`%APPDATA%\MechaSharkCompanion\skins\`, or `./skins/` next to a portable `.exe`).
2. Drop a folder with transparent RGBA PNGs aligned to the target character canvas (`1752x2336` for Mecha-Shark, `1784x2240` for Quasar; for example `skins/my-skin/torso_base.png` and an optional `skin.json` like `{"label": "my-skin", "character": "mecha_shark"}`).
3. Changes hot-reload automatically, or click the HUD refresh button (or tray **Reload Skins**).

[scripts/Install-Skin.bat](scripts/Install-Skin.bat) and [scripts/Uninstall-Skin.bat](scripts/Uninstall-Skin.bat) provide one-click installation for skin packs.

## Antigravity Integration (Optional)

Enable **Antigravity Global Hook** from the system tray. This adds `Mecha-Shark-Companion.exe --hook` to `~/.gemini/config/hooks.json` (backing up the existing file to `hooks.json.bak`) with no Python required.

During active turns, a read-only Windows UI Automation watcher shows live reply bubbles (`responding`) and approval prompts (`waiting`), and stays dormant while `idle`. A local HTTP/SSE API is also available at `http://127.0.0.1:8765` (`/api/health`, `/api/state`, `/api/events`).

## Build from Source

Prerequisites: Windows 10/11, Visual Studio C++ Build Tools, Rust (stable MSVC), Node.js 20+.

> Close any running `Mecha-Shark-Companion.exe` (or `mecha-shark-companion.exe`) instance before rebuilding so Windows does not lock the target binary during linking.

```powershell
# Tauri v2 (Recommended, WebView2 + NSIS/MSI installers)
npm install
npm run build

# Pure-Rust wgpu native overlay (Experimental / frozen at v1.2.2)
node scripts/stage_frontend.mjs
cargo build --release --manifest-path native/Cargo.toml
```

Browser-only dev server (Python 3):

```powershell
python -X utf8 bridge/server.py --port 8765
# http://127.0.0.1:8765/viewer/
```

## License

- **Code** (`viewer/`, `src-tauri/src/`, `native/`, `bridge/`, `scripts/`): [MIT](LICENSE)
- **Artwork & Icons** (`assets/`, `src-tauri/icons/`): [CC BY-NC-SA 4.0](LICENSE-ASSETS)

See [CREDITS.md](CREDITS.md) for details.
