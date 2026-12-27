<p align="center">
  <img src="assets/cover.png" alt="Agent Companion" width="760">
</p>

<p align="center">
  A lightweight 2.5D desktop companion overlay for Windows.<br>
  Works standalone with transparent click-through, and reacts in real time when connected to AI coding agents such as Antigravity and Codex.
</p>

<p align="center">
  <a href="../../releases/latest"><img src="https://img.shields.io/github/v/release/jetdragon111/agent-companion?label=Download%20Latest&style=for-the-badge&color=0ea5e9" alt="Download Latest Release"></a>
</p>

<p align="center">
  <b>English</b> | <a href="README.ko.md">한국어</a>
</p>

## Preview

<p align="center">
  <img src="assets/preview/demo_antigravity.webp" width="760" alt="Live Antigravity state sync demo">
</p>

<details>
<summary><b>Show interactions &amp; individual state previews (10 animated clips)</b></summary>

<table>
  <tr>
    <td align="center"><img src="assets/preview/01_head_pat.webp" width="220" alt="Head pat"></td>
    <td align="center"><img src="assets/preview/02_touch_arm_chest_abs.webp" width="220" alt="Poke and rub"></td>
    <td align="center"><img src="assets/preview/03_sleep_and_wake.webp" width="220" alt="Sleep and wake"></td>
  </tr>
  <tr>
    <td align="center">Head pat</td>
    <td align="center">Poke &amp; rub</td>
    <td align="center">Drowsy, sleep &amp; wake</td>
  </tr>
</table>

<table>
  <tr>
    <td align="center"><img src="assets/preview/04_thinking.webp" width="220" alt="Thinking"></td>
    <td align="center"><img src="assets/preview/05_working.webp" width="220" alt="Working"></td>
    <td align="center"><img src="assets/preview/06_waiting_confirmation.webp" width="220" alt="Waiting"></td>
  </tr>
  <tr>
    <td align="center">Thinking</td>
    <td align="center">Working</td>
    <td align="center">Waiting for input</td>
  </tr>
</table>

<table>
  <tr>
    <td align="center"><img src="assets/preview/07_reporting.webp" width="170" alt="Responding"></td>
    <td align="center"><img src="assets/preview/08_completed_proud.webp" width="170" alt="Done"></td>
    <td align="center"><img src="assets/preview/10_overheat_steam_sparks.webp" width="170" alt="Overheat"></td>
    <td align="center"><img src="assets/preview/09_error_glitch.webp" width="170" alt="Error"></td>
  </tr>
  <tr>
    <td align="center">Responding</td>
    <td align="center">Done</td>
    <td align="center">Overheat (long tasks)</td>
    <td align="center">Error</td>
  </tr>
</table>

</details>

### Built-in Characters

- **Mecha-Shark**: A dependable mechanical shark with a black artificial muscle frame.
- **Quasar**: A composed, white-armored mechanical dragon from the distant future, looking for ordinary company.

## Features

- **Touch Interaction & Agent Sync**: Pet or poke the character directly on your desktop, or connect to Antigravity and OpenAI Codex (Desktop App & CLI) to reflect 9 live agent states (`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`).
- **Auto-Hide on Fullscreen & Edge Retreat**: Automatically tucks away when fullscreen videos or games run on the same monitor (or hide manually anytime via the quick-hide button / optional `Ctrl+Alt+H` shortcut), with separate **Full Hide** (0% GPU sleep + edge status bar) and **Partial Hide** (adjustable peek + priority alert pop-in) styles.
- **Low Resource Usage**: Uses around 190-220 MB RAM during normal use (~250-310 MB with optional Destruction Mode active), scales frame rate down when idle, and pauses rendering when hidden or on another virtual desktop.
- **Click-Through Overlay**: Clicks outside the character silhouette pass directly through to windows underneath.
- **Screen Rim Light & Audio Reactive**: Optional desktop-edge color reflection and system audio beat/speech reactivity (audio reactive is off by default).
- **Custom Skins**: Swap character layer PNG/WebP files at runtime without rebuilding the app.
- **Update Notifications**: Non-intrusive read-only check against GitHub Releases notifies you when a new version is available and opens the release page on click (never downloads or runs binaries automatically).

<details>
<summary><b>Destruction Mode (Optional)</b></summary>

<br>

<p align="center">
  <img src="assets/preview/destruction_mode.webp" width="320" alt="Mecha-Shark Destruction Mode preview">
</p>

An optional 2.5D mechanical damage sandbox for **Mecha-Shark** (`Agent-Companion-Destruction-windows-x64.zip`). It is **OFF by default** (using zero extra VRAM until enabled in HUD > **Destruction Mode**) and can be restored instantly with 1-click **Repair All** (or <kbd>R</kbd>).

- **6 Tools + Hand Mode**: Switch between normal petting (`Hand`) and `Hammer`, `Laser`, `Railgun`, `Shock`, `Flamethrower`, and `Sticky Bomb` from a draggable, collapsible floating toolbar.
- **Active Defense & Self-Aid**: Mecha-Shark physically guards incoming threats with 3-height arm poses, reacts to damaged optics or resting states, peels off sticky bombs, pats out fires, and covers leaking fuel tanks.
- **Layered Mechanical Damage**: Crack outer armor to expose internal machinery, trigger localized short-circuits, fires, and oil leaks, sever limbs/tail/head with dangling wires and hoses, or restore everything in one click.

</details>

## Getting Started

1. Download **`Agent-Companion-windows-x64.zip`** (lightweight companion-only Lite edition) or **`Agent-Companion-Destruction-windows-x64.zip`** (Full edition adding an opt-in 2.5D Mechanical Destruction Mode for Mecha-Shark) from [Releases](../../releases/latest).
2. Extract the zip and run **`Agent-Companion.exe`**.
3. Passive log watching works automatically for Antigravity and Codex. For instant turn/approval notifications, press <kbd>H</kbd> (or click the gear icon) > **Agent Sync & System**, and optionally enable **Antigravity Global Hook** and/or **Codex Global Hook** (no Python required).

Because this is an unsigned open-source build, Windows SmartScreen may warn on first launch. Click **More info > Run anyway**, or build from source below.

## Controls

| Action | Control |
|---|---|
| Poke, rub, or pet | <kbd>Click</kbd> / <kbd>Drag</kbd> on character |
| Pan viewpoint | <kbd>Right-Drag</kbd>, <kbd>Middle-Drag</kbd>, or <kbd>Ctrl</kbd> + <kbd>Drag</kbd> |
| Zoom viewpoint | <kbd>Scroll</kbd> (**Reset** restores the current preset) |
| Move / resize window | <kbd>Shift</kbd> + <kbd>Drag</kbd> or <kbd>Alt</kbd> + <kbd>Drag</kbd>; toggle HUD **Move / Resize Window** (or tray **Unlock Move & Resize**) |
| Hide / restore | Click the quick-hide button next to the gear icon (or optional global <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>H</kbd>); click the edge bar or peeking character to restore |
| Shortcuts | <kbd>H</kbd> toggle HUD, <kbd>1</kbd>-<kbd>9</kbd> preview states, <kbd>Esc</kbd> lock move / close HUD, Mouse Back / <kbd>Alt</kbd>+<kbd>←</kbd> go back |

Open the HUD gear menu (`⚙` / <kbd>H</kbd>) to browse drill-down pages for characters (`Mecha-Shark` / `Quasar`), language (`EN` / `한국어`), HUD theme (`Light` / `Dark`), skins, camera presets, hide settings (fullscreen auto-hide, Full/Partial hide styles, `Ctrl+Alt+H` hotkey), SFX, FPS mode (`30 Eco` / `60 fps` / `120 Auto`), screen rim light, audio reactivity, agent hooks, startup/virtual-desktop toggles, and update checks. Right-click the system tray icon for quick recovery actions (`Toggle HUD`, `Hide / Show Companion`, `Unlock Move & Resize`, `Reset Position & Size`, `Quit`).

## Custom Skins

1. Open the HUD (`⚙` / <kbd>H</kbd>) > **Character & View** > **Character Skin** > click the folder icon (`%APPDATA%\AgentCompanion\skins\`, or `./skins/` next to a portable `.exe`).
2. Add a folder containing transparent RGBA PNG or WebP layers aligned to the target canvas (`1752x2336` for Mecha-Shark, `1784x2240` for Quasar; for example `skins/my-skin/torso_base.png` or `.webp` and an optional `skin.json` such as `{"label": "my-skin", "character": "mecha_shark"}`).
3. New or updated files reload automatically, or you can refresh manually using the HUD reload icon.

Batch helpers for skin packs are included in [scripts/Install-Skin.bat](scripts/Install-Skin.bat) and [scripts/Uninstall-Skin.bat](scripts/Uninstall-Skin.bat).

## FAQ

<details>
<summary><b>How much RAM and CPU does it use?</b></summary>

Normal usage sits around 190-220 MB RAM (Lite edition / Destruction Mode OFF), or ~250-310 MB when Destruction Mode is actively used in the Full edition. Frame rate throttles down automatically while idle or hidden, and optional background watchers (UI Automation, ambient rim sampling, WASAPI audio) stay dormant when not in use.

</details>

<details>
<summary><b>Can I use it without Antigravity or Codex?</b></summary>

Yes. It runs standalone as a desktop companion out of the box. You can preview all 9 states anytime with keys <kbd>1</kbd>-<kbd>9</kbd>, or drive it from your own scripts through the local HTTP API.

</details>

## Developers

<details>
<summary><b>Agent Integration, Local API &amp; Architecture</b></summary>

### Antigravity &amp; Codex Global Hooks, Watchers &amp; UIA
- Enabling **Agent Sync & System > Antigravity Global Hook** in the HUD adds `Agent-Companion.exe --hook` to `~/.gemini/config/hooks.json` (backing up the existing file to `hooks.json.bak`). During active Antigravity turns only, a read-only Windows UI Automation watcher captures live streaming replies (`responding`) and approval/choice prompts (`waiting`), and sleeps at 0% CPU while idle.
- Enabling **Agent Sync & System > Codex Global Hook** in the HUD merges non-blocking (`async: true`) `Agent-Companion.exe --hook-codex` entries into `~/.codex/hooks.json`, paired with a tiered `~/.codex/sessions/**/rollout-*.jsonl` watcher for live commentary, tool status, waiting prompts, and final replies.
- When both agents run together, Last-Active-Wins arbitration protects the currently active agent from passive `idle`/`done` events from the other agent. See [docs/STATE_BRIDGE.md](docs/STATE_BRIDGE.md) for the full state transition specification.

### Local HTTP / SSE API (`http://127.0.0.1:8765`)
Requests are restricted to local origins (`127.0.0.1`, `localhost`, `tauri.localhost`). External agents or CLI scripts can drive companion states directly:

| Endpoint | Description |
|---|---|
| `GET /api/health` | Health check and active state metadata |
| `GET /api/state` | Current state snapshot (`state`, `seq`, bubbles, tool info) |
| `POST /api/state` | Push a state update (`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`) |
| `GET /api/events` | Server-Sent Events (SSE) stream for live state updates |

### Architecture
- **Frontend (`viewer/`)**: Zero-dependency HTML/CSS/ES Modules + WebGL2 2.5D deformable mesh, 120 Hz fixed-timestep spring physics, and particle VFX.
- **Desktop Host (`src-tauri/`)**: Tauri v2 (Rust + Edge WebView2) handling click-through overlay, tray/IPC, skins watcher, ambient rim sampling, WASAPI loopback audio reactivity, and scoped UIA watching.
- **Fallback Server (`bridge/`)**: Python 3 local server for browser-only development (`python -X utf8 bridge/server.py --port 8765`).

</details>

<details>
<summary><b>Build from Source</b></summary>

### Prerequisites
Windows 10/11, Visual Studio C++ Build Tools, Rust (stable MSVC), Node.js 20+.

Close any running `Agent-Companion.exe` (or `agent-companion.exe`) instance before rebuilding so Windows does not lock the binary during linking.

```powershell
# Tauri v2 Full edition (WebView2 + NSIS/MSI installers, includes opt-in Destruction Mode)
npm install
npm run build

# Tauri v2 Lite edition (companion-only, strips Destruction Mode modules and assets)
npm run build:lite
```

Browser-only dev server (Python 3):

```powershell
python -X utf8 bridge/server.py --port 8765
# Open http://127.0.0.1:8765/viewer/
```

</details>

<details>
<summary><b>License &amp; Credits</b></summary>

- **Source Code** (`viewer/`, `src-tauri/src/`, `bridge/`, `scripts/`): [MIT](LICENSE)
- **Artwork &amp; Icons** (`assets/`, `src-tauri/icons/`): [CC BY-NC-SA 4.0](LICENSE-ASSETS) (non-commercial)

See [CREDITS.md](CREDITS.md) for details.

</details>
