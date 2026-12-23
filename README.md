<p align="center">
  <img src="assets/cover.png" alt="Agent Companion" width="760">
</p>

<h1 align="center">Agent Companion</h1>

<p align="center">
  Interactive 2.5D desktop companion overlay for Windows.<br>
  Works standalone on your desktop, and reacts in real time to AI coding agents (Antigravity, with more integrations planned).
</p>

<p align="center">
  <a href="../../releases/latest"><img src="https://img.shields.io/github/v/release/jetdragon111/agent-companion?label=Download%20Latest&style=for-the-badge&color=0ea5e9" alt="Download Latest Release"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D6?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10/11">
  <a href="LICENSE"><img src="https://img.shields.io/badge/Code-MIT-22c55e?style=for-the-badge" alt="MIT License"></a>
  <a href="LICENSE-ASSETS"><img src="https://img.shields.io/badge/Art-CC%20BY--NC--SA%204.0-f59e0b?style=for-the-badge" alt="CC BY-NC-SA 4.0"></a>
</p>

<p align="center">
  <b>English</b> | <a href="README.ko.md">한국어</a>
</p>

---

## Preview

<!--
DEMO VIDEO:
Drag and drop your MP4 recording into any GitHub Issue/PR comment box to get a
https://github.com/user-attachments/assets/... link, then paste that link on its own line below.
-->

### Built-in Characters

| Mecha-Shark | Quasar |
| :---: | :---: |
| <!-- <img src="assets/preview/mecha-shark.png" alt="Mecha-Shark" width="320"> --> **Mecha-Shark** | <!-- <img src="assets/preview/quasar.png" alt="Quasar" width="320"> --> **Quasar** |
| Soft-muscle tactile physics, procedural suit finish, classic 18-layer rig (`1752x2336`) | Articulated wings and horns, subtle dense-armor give, 20-layer rig (`1784x2240`) |

## Highlights

- **Standalone or Agent-Synced**: Pet, poke, and interact anytime on your desktop, or sync with live agent states (`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`).
- **Lightweight Footprint**: ~220 MB RAM on Windows (Tauri v2 + WebGL2), adaptive FPS scaling, and near-zero CPU when idle or hidden.
- **Unobtrusive Overlay**: Transparent background clicks pass right through to your underlying windows.
- **Ambient Rim & Audio Reactive**: Optional screen-edge ambient rim lighting and system audio beat/speech reaction (off by default).
- **Custom Skins**: Drop transparent RGBA layer PNGs into the skins folder to hot-reload variants without rebuilding.

## Quick Start

1. Download **`Mecha-Shark-Companion-windows-x64-recommended.zip`** from [Releases](../../releases/latest).
2. Extract the archive and run **`Mecha-Shark-Companion.exe`**.
3. *(Optional)* Right-click the system tray icon and enable **Antigravity Global Hook** to sync with Antigravity automatically (no Python required).

> [!NOTE]
> This is an unsigned open-source build. If Windows SmartScreen appears on first launch, click **More info > Run anyway**, or build from source in the Developer section below.

## Controls

| Action | Control |
|---|---|
| Poke, rub, or pet | <kbd>Click</kbd> / <kbd>Drag</kbd> on character |
| Pan viewpoint | <kbd>Right-Drag</kbd>, <kbd>Middle-Drag</kbd>, <kbd>Ctrl</kbd> + <kbd>Drag</kbd>, or HUD **Pan View** |
| Zoom viewpoint | <kbd>Scroll</kbd> (**Reset** restores preset) |
| Move / resize window | <kbd>Shift</kbd> + <kbd>Drag</kbd> or <kbd>Alt</kbd> + <kbd>Drag</kbd>; toggle HUD **Move / Resize Window** (or tray **Unlock Move & Resize**) |
| Shortcuts | <kbd>H</kbd> toggle HUD, <kbd>1</kbd>-<kbd>9</kbd> preview states, <kbd>Esc</kbd> lock move/pan |

Use the HUD gear icon (`⚙`) or the system tray to switch characters (`Mecha-Shark` / `Quasar`), language (`EN` / `한국어`), skins, camera presets, SFX, FPS cap, ambient rim lighting, audio reactivity, and virtual desktop visibility.

## Custom Skins

Swap character layers without rebuilding:

1. Right-click the tray icon > **Character Variant** > **Open Skins Folder...** (`%APPDATA%\MechaSharkCompanion\skins\`, or `./skins/` next to a portable `.exe`).
2. Add a folder with transparent RGBA PNGs aligned to the target character canvas (`1752x2336` for Mecha-Shark, `1784x2240` for Quasar; e.g. `skins/my-skin/torso_base.png` and optional `skin.json` such as `{"label": "my-skin", "character": "mecha_shark"}`).
3. Changes hot-reload automatically, or click the HUD refresh button (or tray **Reload Skins**).

One-click helpers: [scripts/Install-Skin.bat](scripts/Install-Skin.bat) and [scripts/Uninstall-Skin.bat](scripts/Uninstall-Skin.bat).

## FAQ

<details>
<summary><b>How much RAM / CPU does it use?</b></summary>

Around ~220 MB RAM under normal use (reduced from ~650 MB via Rust + tight-cropped WebGL2 textures). Idle/hidden states throttle down automatically, and optional watchers (UI Automation, Ambient Rim, WASAPI Audio) stay dormant when unused.

</details>

<details>
<summary><b>Can I use it without Antigravity?</b></summary>

Yes. It works as a standalone interactive 2.5D desktop companion out of the box. You can also preview all 9 states anytime with keys <kbd>1</kbd>-<kbd>9</kbd> or drive it via the local HTTP API.

</details>

---

> [!NOTE]
> **For Developers & AI Agents**: Expand the sections below for the local HTTP/SSE API, architecture notes, source build steps, and legacy experimental builds.

<details>
<summary><b>Developer & Agent Integration (Hooks, Local API, Architecture)</b></summary>

### Antigravity Global Hook & UIA Watcher
- Enabling **Antigravity Global Hook** from the tray adds `Mecha-Shark-Companion.exe --hook` to `~/.gemini/config/hooks.json` (backing up the existing file to `hooks.json.bak`).
- During active agent turns only, a read-only Windows UI Automation watcher shows live reply bubbles (`responding`) and approval prompts (`waiting`), and stays completely dormant while `idle`.

### Local HTTP / SSE API (`http://127.0.0.1:8765`)
Local-origin requests only (`127.0.0.1`, `localhost`, `tauri.localhost`). Any external agent or script (such as future Codex or custom CLI hooks) can drive companion states directly:

| Endpoint | Description |
|---|---|
| `GET /api/health` | Health check and active state metadata |
| `GET /api/state` | Current state snapshot (`state`, `seq`, message, tool info) |
| `POST /api/state` | Push a state update (`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`) |
| `GET /api/events` | Server-Sent Events (SSE) stream for live state updates |

### Architecture Summary
- **Frontend (`viewer/`)**: Zero-dependency HTML/CSS/ES Modules + WebGL2 2.5D deformable mesh, 120Hz fixed-timestep spring physics, and particle VFX.
- **Desktop Host (`src-tauri/`)**: Tauri v2 (Rust + Edge WebView2) handling transparent click-through, tray/IPC, skins watcher, optional Ambient Rim sampling, WASAPI loopback audio reactivity, and scoped UIA watcher.
- **Fallback Server (`bridge/`)**: Python 3 local server for browser-only testing (`python -X utf8 bridge/server.py --port 8765`).

</details>

<details>
<summary><b>Build from Source & Legacy Experimental Build</b></summary>

### Prerequisites
Windows 10/11, Visual Studio C++ Build Tools, Rust (stable MSVC), Node.js 20+.

> Close any running `Mecha-Shark-Companion.exe` (or `mecha-shark-companion.exe`) instance before rebuilding so Windows does not lock the target binary during linking.

```powershell
# Tauri v2 (Primary build, WebView2 + NSIS/MSI installers)
npm install
npm run build
```

Browser-only dev server (Python 3):

```powershell
python -X utf8 bridge/server.py --port 8765
# Open http://127.0.0.1:8765/viewer/
```

### Legacy Experimental Build (Pure-Rust `wgpu` / DirectX 12)
Frozen at **v1.2.2** (`Mecha-Shark-Companion-windows-x64-native-experimental.zip`). Does not include v1.3.0+ ambient rim lighting, audio reactivity, or multi-character rigging upgrades, and may have GPU driver/DPI quirks.

```powershell
node scripts/stage_frontend.mjs
cargo build --release --manifest-path native/Cargo.toml
```

</details>

<details>
<summary><b>License & Credits</b></summary>

- **Source Code** (`viewer/`, `src-tauri/src/`, `native/`, `bridge/`, `scripts/`): [MIT](LICENSE)
- **Artwork & Icons** (`assets/`, `src-tauri/icons/`): [CC BY-NC-SA 4.0](LICENSE-ASSETS) (non-commercial)

See [CREDITS.md](CREDITS.md) for full details.

</details>
