# Changelog

All notable changes to Agent Companion are documented in this file.

## v2.1.1

- Downscaled large body, limb, wing, tail, and guard exterior textures to `0.80x` during staging (keeping face and eye layers at `1.0x`) and capped HiDPI canvas DPR at `1.5`, cutting GPU layer RGBA by 22-34% and Full binary size by ~1.5 MB.
- Upgraded Mecha-Shark Destruction Mode internal physics so exposed black muscles on arms, legs, and groin keep full elasticity while chest core, belly fuel tank, and limb hydraulic cylinders and motors lock rigidly, and fixed intact outer-thigh armor silhouette outlines from warping during inner-thigh pulls.
- Coupled part severance durability and HUD Outer Armor directly to real opaque eroded pixels across all weapons (fixing laser cutter desync and ghost wing zones), refactored viewer scripts into ES modules, and cleaned up dead buffers and duplicated drag-stamping code.
- Hardened Antigravity and Codex bridge turn tracking, reply deduplication, unhandled key forwarding, hide/peek settings persistence, and boot-sole landing dust placement.

## v2.1.0

- Added fullscreen auto-hide and manual edge retreat (Full Hide / Partial Hide styles, opt-in `Ctrl+Alt+H` shortcut, and punchy leap-in landing VFX).
- Reorganized the settings HUD into mobile-style drill-down pages with quick audio and window controls on Home.
- Reduced GPU/RAM overhead (`depth: false`, immutable `texStorage2D`, single-channel `R8` fluid FBO, async skin/settings IPC, and leaner WebView2 flags).
- Fixed Destruction Mode bugs (flamethrower nozzle VFX, guard-pose stamp aspect, laser drag BFS spikes, fuel/oil leak sync), Rust bridge race conditions, and fallback server path handling.

## v2.0.1

- Brought all severed hip dangling wires and hoses (`leg_left`, `leg_right`) in front of `pelvis_base` (`z = 19`) and widened their horizontal spacing and fan angles across the hip sockets so bundles no longer hide behind the pelvis or clump together.
- Removed the 6-bomb silent eviction cap in `OrdnanceManager` (`viewer/destruction-physics.js`) so planting 7+ sticky bombs simultaneously no longer deletes earlier planted bombs (replaced with a generous 48-charge safety ceiling).
- Added a Destruction Mode overview and preview image (`assets/preview/destruction_mode.webp`) to `README.md` and `README.ko.md`.

## v2.0.0

### Opt-In 2.5D Mechanical Destruction Mode (Mecha-Shark, Full Edition)
- Added an opt-in 2.5D mechanical destruction and physical active defense sandbox for Mecha-Shark (`viewer/destruction.js`, `viewer/destruction-tools.js`, `viewer/destruction-status.js`, `viewer/destruction-physics.js`). Destruction Mode defaults to OFF (`0 MB` extra VRAM/RAM until enabled) and stays automatically hidden/disabled on Quasar.
- Added single-codebase dual-edition packaging (`AGY_EDITION=lite|full`, `npm run build` / `npm run build:lite`): releases now ship both `Agent-Companion-windows-x64.zip` (lightweight companion-only Lite edition with all destruction code and assets stripped) and `Agent-Companion-Destruction-windows-x64.zip` (Full edition with opt-in Destruction Mode).
- Added a `Hand` normal-interaction mode alongside 6 distinct tools (`Hammer`, `Laser`, `Railgun`, `Shock`, `Flamethrower`, and 2D ballistic `Sticky Bomb`), controlled via a draggable/collapsible floating rail (`#destructionBar` with tight live window-edge horizontal/vertical snapping) and a collapsed `Destruction Mode` HUD accordion (`#secDestruction`) with live outer/inner armor integrity bars and 1-click `Repair All`.
- Added shoulder-locked 3-height physical active guarding (`guard_high`, `guard_middle`, `guard_low` with dedicated L/R exterior and internal sprites, shared arm-sleeve damage sync, and body-local slump-aware threat tracking), individual L/R optic destruction with blind-side lag and delayed post-hit blind guarding, `drowsy`/`sleeping` defense scaling, and autonomous self-aid (`brush_off` sticky bombs, `pat_fire`, `plug_leak`).
- Split Mecha-Shark's lower body into 20 layers (`pelvis_base`, `leg_left`, `leg_right`), added 10 dedicated per-part internal anatomy layers and 6 guard internal layers, localized armor wear and floating armor shard pruning, non-destructive concave dent buckling, neck-bore background cutout protection, per-part status effects (`short_circuit`, `fire`, `oil_leak`), unified cel-shaded 2D metaball fluid leaks/ruptures, non-explosive `power_core` shutdown freeze, composite head/limb severance with 1-leg tilt, 2-leg gravity floor slump and floor-curled tail, and socket-welded 3-segment FK dangling wires and hydraulic hoses.

### Performance, Memory & Cleanup
- Added on-demand lazy GPU loading and Repair-time unloading (`disposeDamagedInternals()`) for guard poses, per-part internals (staged at `0.75x` lossless WebP without mipmaps), dangling cables, and shared BFS island-pruning scratch buffers, keeping Full Edition runtime RAM around ~250 MB while armed and ~310 MB at peak damage (Lite Edition ~190 MB).
- Optimized Destruction Mode shaders, damage uploads, and LTPO frame pacing: skipped 9-tap vertex damage sampling on rigid layers, removed duplicate fragment samples and dead shader helpers, switched thermal glow decay to framerate-independent hot-rect `texSubImage2D` dirty uploads, pooled ordnance visuals, prevented resting severed cables from locking `120 Auto` at 120 fps, and fixed async guard-pose cancellation VRAM leaks.
- Removed obsolete pre-Tauri browser popup scripts (`bridge/launch_widget.ps1`, `bridge/start_widget.bat`) and unused matrix helper wrappers in `viewer/engine.js`, and expanded automated rigging & destruction QA (`scripts/qa_mesh_deform.mjs`, 103 Suite 9 checks).

## v1.5.3

### Antigravity Live Sync & Bilingual UIA
- Added English and Korean bilingual UI markers to `src-tauri/src/uia_watcher.rs`, restoring live streaming (`responding`) and approval/choice (`waiting`) detection on Korean Antigravity desktop UIs.
- Upgraded Antigravity's `transcript.jsonl` watcher in `src-tauri/src/bridge.rs` to open-handle live byte-offset incremental delta tailing (`2.5s` active/idle discovery, top-6 hot conversations, `transcript_full.jsonl` single-file canonicalization, `GENERIC` `RUNNING`/`ERROR` handling, and pending Turn-0 hint support) and enriched `hook.rs` `SessionStart`/`PostToolUse` `transcriptPath` payloads.

### HUD System Integration & Slim System Tray
- Moved `Antigravity Global Hook`, `Codex Global Hook`, `Show on All Desktops`, and `Start with Windows` into the collapsed HUD `System & Integration` (`시스템 · 연동`) accordion (Tauri-only, async `spawn_blocking` IPC, fresh sync on HUD open/expand, and portable autostart exe-existence check).
- Slimmed the System Tray right-click menu to 4 rescue actions (`Toggle HUD`, `Unlock Move & Resize`, `Reset Position & Size`, `Quit`).

### Rigging, Skin Persistence & Docs Fixes
- Fixed Quasar's `drowsy` eyelid height lifting too close to `idle` by compensating `drowsy` and `sleeping` eyelid curves for characters with deeper eyelid dead-zones (`eyelidSquintFloor` / `idleEyelidBase`) in `viewer/rig.js`, with automated regression coverage in `scripts/qa_mesh_deform.mjs`.
- Fixed manual `sleeping -> drowsy` transitions immediately reverting to `sleeping` on the next frame by resetting `idleElapsed` back to the `300s` drowsy threshold when exiting `sleeping`.
- Fixed Quasar's `neck_collar` covering the white diamond sternum armor plate on `torso_base` by moving `neck_collar` behind `torso_base` (`z=28` vs `z=30`) with `26px` downward behind-chest backing so downward chest motion never exposes a seam.
- Added per-character `rigConfig.torsoSoftZones` (`uTorsoZones` in `viewer/engine.js`) and calibrated Quasar's chest/abs split (`hitZoneSplits`, `zoneCenters`, `torsoSoftZones: [0.015, 0.085, 0.42, 0.28]`) so touching Quasar's upper chest and abs flexes cleanly in separate zones at subtle armor-plate amplitude (`softMuscleScale: 0.25`).
- Fixed selected character skins (`standard` / external variations) resetting to `standard` when switching characters: `viewer/index.html` now saves and restores per-character skin selections (`mechaShark.variant.<charId>`) before rendering resumes after character switches and across app restarts.
- Rewrote the `Built-in Characters` descriptions in `README.md` and `README.ko.md`.

## v1.5.2

### Quasar Asset & Rigging Polish
- Added subtle under-brow ridge shading beneath `brow_l` to match `brow_r` while preserving the crisp brow stroke and existing glabella shadow.
- Balanced the character-left lower shin width on `legs_base` to match the right shin (within +/-1-2px) using edge-preserving horizontal resampling so the outer ink lines stay razor-sharp without making the left leg wider than the right.
- Neutralized the cool-blue color cast on the thin curled tip of `tail_back` (luminance-preserving chroma correction) so the tip plates blend cleanly with the neutral metallic grey of the mid-tail.
- Tightened Quasar `horns` counter-parallax and near-critical spring damping (`stiffness: 150`, `damping: 20`, `mass: 0.75`, reduced head-velocity drive and rotation clamp) so the horns feel solidly mounted to the skull with subtle 2.5D depth instead of wobbling excessively with body motion.

### Camera Persistence Fix
- Fixed custom camera zoom and pan position resetting to the base preset whenever switching characters: `viewer/index.html` now tracks and persists per-character custom camera views (with shared fallback for first-time switches) and restores them immediately after `loadManifest()` with zero 1-frame reset flash.

## v1.5.1

### Adaptive 120 Auto FPS & Motion-Based Pacing
- Replaced the single 30 fps switch in `Backdrop & Performance` (and Tray `Performance`) with a 3-mode frame rate control: `30 Eco | 60 fps | 120 Auto` (`30 절전 | 60 fps | 120 자동`).
- `120 Auto` runs at 60 fps normally and boosts automatically to 120 fps based on actual rendered character pose-delta speed (with fast-attack/slow-release envelope and Schmitt hysteresis), covering energetic states (`done`, `responding`, `waiting`), touch reactions, brisk near-cursor head/eye turns, music groove, and HUD/camera transitions, while staying at 60 fps during calm `idle`/`working` or far-away cursor movement and throttling to 30/15/0 fps when resting or hidden.
- Gated `setPointerNormalized` `gazeAttention` updates by distance (`pointerDistNorm <= 1.75`) so far-away mouse movement no longer causes micro-oscillation or unintended 120 fps wakeups.

### Binary & Bundle Size Diet (~29% Smaller)
- Upgraded `scripts/stage_frontend.mjs` with parallel SHA-256-cached lossless WebP (`method=6`, `exact=true` on edge-bleed face layers `head_base`/`jaw_lower`, zero-dependency PNG fallback), shrinking staged character textures by ~44%.
- Added `.png` and `.webp` external skin support across Tauri binary IPC (`skins.rs`), `bridge.rs`, `bridge/server.py`, `viewer/index.html`, and `scripts/Install-Skin.bat` / `scripts/Uninstall-Skin.bat`.
- Switched the System Tray icon to a raw 32x32 RGBA asset (`src-tauri/icons/tray_32x32.rgba`, dropping `tauri` `image-png`), removed the unused `Pretendard-Regular.subset.woff2` font subset (-261 KB), and switched release builds to `opt-level = "z"` (`agent-companion.exe` 13.86 MB -> 9.89 MB, NSIS 10.74 MB -> 7.22 MB).

### Bug Fixes & Visual Polish
- Fixed post-reply `idle -> responding -> done` loops in `src-tauri/src/bridge.rs` caused by periodic 12s full scans evicting `active_hint` (`transcript_full.jsonl`), normalized `transcript_full.jsonl` reply keys, and guarded `on_watcher_final_reply_from` against re-announcing already-announced keys while idle.
- Replaced the bottom-sheet HUD character lift with a critically damped 2nd-order spring (`omega = 9.5`) and removed live-WebGL `backdrop-filter` blur on `<= 680px` bottom-sheet panels so opening Settings stays smooth.
- Refreshed Quasar's `head_base.png` to remove an eyebrow-erasure artifact while preserving cheek-seam feathering and 3px RGB edge-bleed, added non-destructive shader belly rounding (`rigConfig.tail.bellyBulge`) to Quasar's tail, and updated `done` sparkle VFX distribution (`randOrganicAuraInto`) so sparkles frame the full silhouette instead of clustering on the torso.

## v1.5.0

### OpenAI Codex Integration & Multi-Agent Arbitration
- Added OpenAI Codex (Desktop App & CLI) integration via non-blocking (`async: true`) global hooks (`~/.codex/hooks.json`, `agent-companion.exe --hook-codex`) and an incremental open-handle `~/.codex/sessions/**/rollout-*.jsonl` watcher immune to frozen Windows NTFS `mtime`, supporting `thinking`, intermediate `commentary` bubbles, tool status, `waiting` prompts, command errors, and final replies.
- Added Last-Active-Wins multi-agent arbitration (`AgentKind`) so Antigravity and Codex can run side by side without passive `idle`/`done` events interrupting the active agent, plus a compact `Agy | Codex` active-agent badge on the collapsed `Agent State` HUD tab and Tray `Hooks` submenu.
- Added [docs/STATE_BRIDGE.md](docs/STATE_BRIDGE.md) documenting the complete Antigravity and Codex state transition, hook, watcher, and arbitration architecture.

### Stability, Audio, Rendering & Bridge Fixes
- Separated `rim_wake` and `audio_reactive` `WakeSignal` instances (with a 150ms rim capture cooldown) so dragging the window never triggers 30 Hz GDI captures or interrupts active WASAPI audio envelopes.
- Fixed click-through deadlocks when exiting `sleeping` or locking Move/Resize mode, unified Tauri gaze input onto `global-cursor`, added keyboard shortcut guards for `<select>` inputs, fixed hidden-HUD focus trapping (`visibility: hidden` + `inert`), fixed `reset_window_size` persistence races, and added `postMessage` local-origin validation.
- Fixed WebGL2/VFX/Rig edge cases: circular eviction in `vfx.js` when reaching `MAX_PARTICLES`, atomic generation-guarded `setVariant` swaps with full GL disposal, `FBO` failure latching, `rig.js` `setState` wake-up ordering and no-op guard, zeroing spring velocities when `physicsStrength == 0`, non-negative `dt` clamping, and async `AudioContext.resume()` playback recovery.
- Hardened Rust and Python bridges: fixed `on_watcher_final_reply_from` bubble overwrite, same-prompt UIA stale detection, atomic `StateHub` transitions with 300s `working` safety TTLs, Codex delta parser precedence and key parity, SSE lag resync and client EOF detection, `GdiFlush()` + `HALFTONE` + combined-strip weighting in `ambient_rim.rs`, automatic Windows default audio device change recovery + `dt`-scaled DSP + 24/32-bit PCM support in `audio_reactive.rs`, atomic `hooks.json` writes with `\\?\` path normalization, nanosecond skin `mtime` + symlink boundary checks, strict semver/URL checks in `updater.rs`, and scoped static serving + timer cleanup in `bridge/server.py` and UTF-8/no-proxy handling in `bridge/agy_hook.py`.

### Performance, GPU, Memory & Binary Size Optimizations
- Pre-baked static 10-tap Ambient Rim masks into 1/4-resolution WebGL2 `R8` textures on layer load/swap (10 RGBA taps -> 1 `R8` tap per pixel), reduced all `rigid` character layers to `1x1` quads, lazily compiled suit-bake shaders, compacted uniform-softness `sampleMap` to 1 byte/pixel, cached rig/engine layer references, removed per-frame VFX allocations/redundant passes, and auto-suspended Web Audio `AudioContext` after idle silence.
- Added a phase-accumulator 60 fps ceiling on 120/144/240 Hz monitors, allowed idle FPS throttling while the HUD is open, removed `#stage` CSS resize transitions (avoiding ~12 WebGL backbuffer reallocations per HUD toggle) and redundant `backdrop-filter` blur passes (keeping lighter `blur(6px)` only on `<= 680px` bottom-sheet overlays), parallelized `registry.json` + `get_settings` startup IPC, cached bubble rects, and removed the unused `Pretendard-Bold.subset.woff2` subset (-264 KB).
- Offloaded blocking HTTP/sequence disk I/O to `spawn_blocking`, replaced 100ms sequence polling with monotonic `sleep_until`, added 16 KB fast-path tail reads and single-open Codex incremental reads with deleted-file pruning, added cached-HWND and last-turn fast-paths in `uia_watcher.rs`, accelerated `audio_reactive.rs` autocorrelation with prefix sums, eliminated double disk scans on skin hot-reload, removed `winreg 0.55` in favor of `Win32_System_Registry`, and trimmed unused `regex` Unicode tables.

## v1.4.2

### App Rename & Cleanup
- Renamed the application package, Tauri executable, installers, tray, hooks, and release artifacts to **Agent Companion** (`agent-companion.exe`, `Agent-Companion-windows-x64.zip`, `%APPDATA%\AgentCompanion\`).
- Removed the discontinued v1.2.2 `native/` experimental crate and simplified the Windows Release CI workflow to ship a single portable ZIP.

### Update Notifications (Read-Only Check)
- Added a lightweight Windows WinHTTP read-only check against GitHub Releases on startup and via the HUD/tray (`Check for Updates` / `업데이트 확인`).
- When a newer release is found, shows a clickable speech bubble toast and switches the HUD button to `Update Available` / `업데이트 발견` to open the GitHub Releases page in the default browser (zero automatic binary downloads).

### Quasar & UX Polish
- Replaced Quasar's eyebrows with enhanced-shadow sprites, tuned resting eyelid/brow composure, and extended `wing_left` / `wing_right` inner waist backing so clicking/flinching wings never exposes a torso seam.
- Fixed head-petting sparkles looping continuously while idle after high happiness buildup.
- Polished Korean HUD labels (`화면 · 사운드 연동`, `화면 빛 반사`, `사운드 연동`, `포즈 · 질감 수동 조정`, `눈 깜빡임`).

## v1.4.1

### HUD & Speech Bubble UI Overhaul (Anodized Titanium / Cockpit Slate)
- Redesigned the WebGL2/Tauri HUD and speech bubbles with the neutral **Anodized Titanium** light default theme and an optional **Cockpit Slate** dark theme (`[data-theme="dark"]`), persisted in `localStorage` via a compact sun/moon vector icon toggle in the footer alongside `EN` / `한국어` and `Quit App`.
- Bundled offline **Pretendard** (`400`/`500`/`600`/`700` KS X 1001 + Latin `.woff2` subsets) under `viewer/fonts/` (staged via `scripts/stage_frontend.mjs` under offline CSP `default-src 'self'; font-src 'self'`) with a Hangul-optimized type scale (`12.5px` section headers, `13.5-14px` controls, `14.5px` bubbles, `tabular-nums` readouts).
- Enforced strict opacity layering: translucent panel and bubble backdrops (`rgba` + `backdrop-filter: blur(8px)`) paired with 100% opaque controls, tracks, cards, active pills, and switches with crisp `1px` control borders (`border_control`), theme-reactive semantic status colors, and theme-reactive slider tracks.
- Removed the persistent top status header so everyday Audio, Camera, and Character controls start immediately at the top of the panel, and added a `6px` themed scrollbar plus a dynamic bottom overflow fade gradient so collapsed utility accordions remain discoverable at a glance.

### Repository Hygiene
- Stopped tracking internal raw-sprite preparation scripts (`scripts/prepare_assets.py`, `scripts/prepare_quasar_assets.py`) that depend on gitignored local source sprites.

## v1.4.0

### Multi-Character Support & Quasar (Mecha-Dragon) Companion
- Added multi-character architecture (`assets/characters/registry.json`) with instant character switching in both the HUD and System Tray, full WebGL2 resource disposal on swap, and per-character external skin scoping (`skin.json` optional `"character"` field, default `"mecha_shark"`).
- Added **Quasar**, a 20-layer native 4:5 (`1784x2240`) white-armored mecha-dragon companion featuring articulated back-shoulder wings (`wing_flap` GPU deform mode 8), horns petting, heavy mechanical inertia with subtle tactile armor give, closed-mouth rest with full speech pseudo-visemes, canonical blue eyes/wing membranes across all 9 states, high-contrast white-armor VFX, calibrated cheek blush placement, subtle eyelid lowering on sensitive-zone touches (`eyelidSquintFloor`), and non-destructive localized thigh/shin proportion elongation (`legExtendPx: 115`, preserving pelvis seams, knee/ankle joints, and clawed feet).

### Small-Window UX, Layout & Antigravity Live Bridge Fixes
- Redesigned speech and status bubbles (`#bubbleStack`) to dock at the bottom edge of the viewport so responses never cover the character's face or expressions; compact windows (`<= 520px` width or `<= 560px` height) automatically display 1 concise caption bubble at a time with comfortable pacing.
- Added a responsive small-window bottom-sheet HUD overlay (`<= 680px` width) that docks Settings in the lower half while smoothly lifting the character's upper body into the unobstructed upper half (preserving the classic right-side split on wider windows `> 680px`).
- Fixed previous-turn agent reply replays when submitting new user prompts: `uia_watcher.rs` (and `bridge/server.py`) now strictly ignore any stale `Agent said` block observed before `Agent working` renders for the new turn, and `read_latest_planner_step()` stops immediately upon encountering a newer `USER_INPUT` entry in `transcript.jsonl`.

### Performance, Memory, VRAM & Storage Optimizations
- Switched dormant Windows UIA streaming watcher (`src-tauri/src/uia_watcher.rs`) from 260ms polling to a race-free `Condvar` `WakeSignal` (0% idle CPU, 512 KB stack) with unit-test verification, moved startup reply-cursor seeding off the UI thread, cached announced reply keys in memory to avoid redundant 512 KB transcript re-reads, and skipped empty resting `spawn_blocking` ticks.
- Unified 5 `%APPDATA%\MechaSharkCompanion\*.txt` preference files into a single `settings.json` (with automatic one-time legacy migration), scoped the System Tray **Character Variant** submenu to the active character, and reduced idle cursor/skin watcher overhead.
- Optimized WebGL2 runtime & staging: removed duplicated 20-tap blur shader code from `FRAG_SRC`, skipped `torso_base` source mipmaps while FBO-baked (with texture reuse on slider drag), added lazy `invWorldMat` inversion, pooled VFX particles (O(1) reuse), paused hidden/occluded rendering at 0 Hz, added per-layer crop padding (`16/18/36px`) + optional `oxipng` auto-detect + minified staged manifests (`Mecha-Shark 22.6 MB`, `Quasar 28.3 MB` GPU RGBA), and gitignored raw character source PNGs (`assets/characters/*/raw/`).

## v1.3.0

### Rigging Physics, Expressions & QA Upgrades (WebGL2 / Tauri v2)
- Added a coupled 120Hz fixed-timestep spring accumulator and optional seeded Mulberry32 PRNG (`setDeterministicSeed`, `stepFixed`) in `viewer/rig.js` so spring feel stays identical across 60/30/24/15 fps adaptive modes and supports deterministic QA replay.
- Added biologically staggered facial reaction and state crossfade timing (`gaze -> brow/lid -> jaw -> blush`) while preserving continuous gesture elapsed time during petting and rubbing.
- Decoupled expressive head yaw parallax from the anti-side-eye iris clamp and added yaw-coupled far-eye and far-brow perspective foreshortening (`rigConfig.yawForeshorten`) calibrated to preserve `head_base` eye-socket bleed margins.
- Upgraded soft-body physics with finite-difference reverse torso-acceleration inertia injection and independent left/right chest and thigh springs (`uSoftJiggleAux`).
- Upgraded `tail_bend` to an arc-length-preserving 3-segment spine FK shader with hybrid motion: smooth weighted armored-shark arc for base wagging plus 3-segment follow-through whip on touch and state impulses.
- Added zero-dependency shader pseudo-visemes on `jaw_open` (`uDeformParams.zw` for mouth width and corner lift) driven by Korean/English bubble typewriter vowels with automatic fallback, plus a subtle `4x4` `eyelid_curve` smile arch on `done` and petting.
- Added automated CPU mesh signed-area inversion, socket-seam weld, determinism, eye-bleed, and 27-pose matrix QA (`scripts/qa_mesh_deform.mjs`), plus an opt-in `?debugSeams=1` live socket/seam overlay and `captureQaMatrix` console API.

### Phase 7: Ambient Rim Lighting, WASAPI Audio Reactive & HUD Updates
- Added lightweight Windows ambient screen-edge rim lighting (`src-tauri/src/ambient_rim.rs`): samples surrounding desktop strips into a reusable 1 KB `16x16` DIB at ~3 Hz (sleeping at 0% CPU when disabled or hidden) with chroma-weighted strength so neutral white backgrounds avoid chalky washout while vivid colors softly tint non-emissive silhouettes via a wide 2-ring shader rim (`14px` on face parts, `34px` on torso/limbs/tail).
- Added opt-in Windows WASAPI loopback audio reactivity (`src-tauri/src/audio_reactive.rs`, default OFF, 0% CPU when disabled, hidden, or silent): runs a zero-FFT 3-band IIR crossover + 160-sample onset/bass-pump autocorrelation (`42-187 BPM`) to separate rhythmic music (including slow ballads, half-time/fast EDM, and sidechain-pumped tracks) from irregular speech and lock onto a calm visual tempo. Rhythmic music drives a smooth half-bar upper-body groove, passive head follow tilt, root-led continuous tail bobbing, dorsal fin perk, and eye glow pulse, while speech stays calm with subtle attentive eye shimmer and tilt (leaving `jaw_lower` untouched).
- Added a dedicated **Reactivity** (`반응`) HUD accordion section and synchronized System Tray checkboxes for **Ambient Rim Light** and **Audio Reactive**, and fixed small-window HUD accordion clipping (`min-height: 0`, `flex-shrink: 0`, auto scroll-into-view).

### Performance, Memory & Storage Optimizations
- Removed unused mobile `staticlib` / `cdylib` crate types and duplicate `windows-sys` dependency from `src-tauri/Cargo.toml` (`crate-type = ["rlib"]`), dramatically reducing Cargo build artifacts and link times, and upgraded `scripts/stage_frontend.mjs` to adaptive per-row PNG filtering (`5.08 MB -> 4.56 MB` staged PNGs, lossless, zero dependencies).
- Replaced dormant busy-sleep polling in `ambient_rim.rs` and `audio_reactive.rs` with a race-free `Condvar` `WakeSignal` (0% CPU and zero wakeups while disabled or hidden), added adaptive static-screen/resting backoff to `ambient_rim.rs`, and halved active autocorrelation DSP rate in `audio_reactive.rs`.
- Upgraded `spawn_transcript_watcher` (`src-tauri/src/bridge.rs`) to tiered hot/cold polling via `spawn_blocking` (tracking active/recent conversations and hook-hinted paths on the fast cadence while deferring full directory rescans to 12s and skipping initial 256 KB parsing of old logs), and removed per-tick `StateHub::snapshot()` heap cloning and stationary-cursor duplicate IPC emissions in `spawn_global_cursor_poller`.
- Pre-baked static `torso_base` 20-tap crevice softening (`uSuitSmooth`) into an offscreen WebGL2 FBO texture on load/slider change (`0` blur taps per frame), switched the WebGL2 backbuffer to `antialias: false` (~11 MB VRAM saved on HiDPI), compacted `softMuscle` `sampleMap` buffers from 4-byte RGBA to 2-byte `[alpha, softness]`, evicted inactive external skin assets from `_layerAssetCache` on skin swaps, and eliminated per-frame allocations in `viewer/rig.js`.
- Switched low-FPS (`30/24/15 fps`) scheduling in `viewer/index.html` to timer-paced wakeups (preventing 60-144 Hz VSync wakeups in idle/sleeping), moved canvas sizing to `ResizeObserver`, skipped DOM updates when the HUD is hidden, cached interactive HUD bounds, and switched hover cursor detection to `isOpaqueAt()`.

## v1.2.2

### Character-Agnostic Studio Graphite UI/UX Overhaul (Native `wgpu` + WebGL2/Tauri 1:1 Parity)
- Redesigned both the pure-Rust `egui` HUD (`native/src/ui.rs`) and the WebGL2/Tauri HUD (`viewer/index.html`, `viewer/style.css`) with a neutral **Studio Graphite** dark matte palette, surface elevation over borders, and zero neon glow or hardcoded cyan chrome so the interface fits any character colorway.
- Reorganized the HUD by usage frequency: integrated Character Title + live flat-dot status badge into the panel header (removing the floating top-left status pill), unified SFX Mute / Volume Slider / Alerts Only into one synchronized audio block, separated Camera Framing segmented presets from Pan View and Move / Resize toggle switches, added formatted Character Skin labels with automatic dropdown fallback above 3 skins, grouped secondary tools (`Antigravity State` 3x3 flat-dot grid, `Backdrop & Performance`, `Companion Tests`, `Manual Rig Overrides`, `Controls & Shortcuts`) into a single hairline-divided accordion card collapsed by default, and pinned `EN / 한국어` + ghost `Quit App` to the panel footer.
- Replaced all remaining Unicode UI glyphs with crisp DPI-independent vector icons (`egui::Painter` paths in native and inline `<svg>` in WebGL2/Tauri) while preserving Windows TrueType hinting and transparent click-through behavior.
- Updated speech and status bubbles to matte Studio Graphite cards with 3px semantic state accent bars.

### Release Channel Priority
- Promoted the optimized Tauri v2 + WebGL2 build (`Mecha-Shark-Companion-windows-x64-recommended.zip`) back to the primary recommended Windows release, and demoted the pure-Rust `wgpu` build (`Mecha-Shark-Companion-windows-x64-native-experimental.zip`) to an experimental frozen build as active development focuses on Tauri v2.

### Antigravity `waiting` Prompt Detection & Audio Polish
- Fixed `Waiting for user input..` multi-question (`ask_question`) prompts occasionally dropping into `working`: added prefix matching for `Waiting for user input`, `Asking N questions`, `Other (...)`, and `Submit ...`, prioritized active `waiting` prompts over mid-turn text streaming, and guarded `PostInvocation` fallback transitions from overwriting an active `waiting` state across both Rust and Python bridges.
- Removed the repeating 2.6-second `work_tick` loop during `working`, gated `thinking`/`working` transition cues to play once per active turn (while preserving immediate playback on manual HUD clicks), softened `state_thinking`/`state_working` tones, and added a 6-second cooldown on `state_responding` cues so multi-step tool turns stay quiet and non-intrusive in `All` SFX mode.

## v1.2.1

### Native `wgpu` HUD, Typography & Click-Through Fixes
- Redesigned the native `egui` HUD to match the WebGL2/Tauri glassmorphic interface: equal-width bordered chip grids, glowing state dots, collapsible cards, custom cyan sliders, left-accented speech bubbles, dynamic full-height panel scaling when resizing the window, and font-independent vector icons (gear, refresh, chevrons, play).
- Improved native Windows font sharpness by enabling full horizontal/vertical TrueType hinting (`SmoothHinting`), disabling subpixel binning blur, loading Segoe UI Semibold / Malgun Gothic Bold weights, snapping painted text coordinates to physical pixels, and syncing `ScreenDescriptor.pixels_per_point`.
- Fixed transparent background click-through in the native overlay by toggling `WS_EX_LAYERED | WS_EX_TRANSPARENT` with `SWP_FRAMECHANGED`, and gated scroll/drag interactions strictly to opaque character pixels and HUD elements.
- Fixed native drag petting/rubbing cutoffs and input bugs: added Win32 mouse capture (`SetCapture` / `ReleaseCapture`), isolated canvas drags from `egui` overlay hit regions, accumulated high-polling-rate mouse deltas in rub mode, synced live cursor coordinates and modifier keys (`Shift` / `Alt` / `Ctrl`) on unfocused clicks, fixed cursor icon flickering, and debounced preference disk writes.
- Fixed Antigravity hook false-positive `error` flashes on successful tool calls (`PostToolUse` / `Stop` with empty or falsy `"error"` values), preserved real tool errors against `PostInvocation` fallback, and fixed UIA `waiting` detection when a composer draft is present.
- Updated `arm_left.png` sprite to remove a stray inner shoulder/bicep edge artifact.

### Localization, Controls & Documentation
- Added an English / Korean (`EN` / `한국어`) language selector in both the HUD and System Tray (default: English), translating all menus, sliders, `waiting` fallback bubble, test speech bubbles, and tray notifications across both the WebGL2/Tauri and pure-Rust `wgpu` apps.
- Added a collapsible **Controls & Shortcuts** guide near the top of the HUD for quick reference without cluttering the overlay.
- Added a minimal GitHub cover banner (`assets/cover.png`), cleaned up `README.md` (English), and added `README.ko.md` (Korean).

## v1.2.0

### Pure-Rust `wgpu` Native Overlay (`native/`)
- Added a standalone, zero-WebView2 Windows desktop overlay built with `winit`, `wgpu` (DX12 DirectComposition premultiplied transparency), `egui`, `tray-icon`, `muda`, and `cpal`.
- Ported all 7 deformable mesh modes, inverse-matrix eye clipping, suit softening/hex pattern, cheek blush, additive eye bloom, 5-shape instanced VFX, 9-state soft-body rig, 12 procedural SFX cues, Korean/English speech bubbles, and external `1752x2336` skin hot-swapping.
- Reduced single-instance runtime footprint from 8 processes (658.2 MB Task Manager Private WS) to 1 native process (213.3 MB Private WS, -67.6%).

### Memory, VRAM & Runtime Optimizations
- Added zero-dependency tight-bbox PNG staging (`scripts/stage_frontend.mjs`) and canonical `1752x2336` UV/mask projection in `viewer/engine.js`, cutting uncompressed GPU RGBA texture memory by 92.2% (281.0 MB -> 21.9 MB) while keeping external `1752x2336` skins 100% drop-in compatible.
- Added selective mipmaps, sequential `createImageBitmap` decoding, and bbox-cropped 1/4-scale `sampleMap` (~18.4 MB -> ~1.1 MB).
- Added adaptive FPS throttling (60 -> 30 idle -> 24 drowsy -> 15 sleeping -> 0 hidden/other virtual desktop), Windows Named Mutex single-instance guard, Tray **Show on All Desktops** toggle, OS-native `FindFirstChangeNotificationW` skin watching, adaptive cursor polling, lean WebView2 browser args, 9-state `bridge/set_state.py` demo, and opt-in Python UIA (`--watch-uia`).

## v1.1.0

### Suit Shader & Visual Quality
- Added non-destructive WebGL2 torso suit softening (`Suit Soften`) to ease deep chest/abs crevices while keeping metallic armor plates and ink outlines crisp.
- Added anti-aliased hexagonal techwear micro-mesh (`Suit Pattern`) across all dark synthetic musculature layers (neck, torso, arms, and thighs), with tapered center-groin scaling on non-standard torso skins so thighs keep full pattern clarity.
- Added articulated upper neck-collar following (`10x8` mesh) so tilting or nodding the head stays flush behind the temples with no side gap.

### Expressions, States & Sleep Progression
- Added a 3-stage idle rest progression: `idle` (0-5m) -> `drowsy` (5m, lightly drooped eyelids below 50%) -> `sleeping` (10m, heavy nodding-off eyelids with clear twilight-cyan eye visibility).
- Added `waiting` state with a bright, curious golden-retriever expression (sunny-gold eyes, symmetric raised brows, head tilt, perked fin, wagging tail, zero chest puff, and question speech bubble).
- Softened `done` state by tucking arms slightly closer to the torso, removing eye-glow flashing, and making eyelid and jaw smile movements clearer.

### Antigravity Live Streaming & Speech Bubbles
- Added a scoped, read-only Windows UI Automation watcher (active only during turns) for real-time `responding` streaming with incremental speech bubbles and automatic `waiting` detection on permission or choice prompts.
- Fixed status bubble vertical jumping/flickering during rapid consecutive tool calls by updating active status pills in-place.
- Anchored UIA parsing after the latest `Worked for` / `Thought for` divider, filtered expanded tool-activity log lines, stopped UIA immediately upon `Agent said`, deduplicated announced sentences across sources, and shortened post-stream `responding` hold durations.

### Overlay UX, Controls & Audio
- Added 8-direction frameless window resize handles, a bottom-right HUD resize grip, persisted window size, and in-window viewpoint panning (`Right-Drag`, `Middle-Drag`, `Ctrl+Drag`, or HUD `Pan View`) with persisted custom view.
- Made rarely-used HUD panels (`Backdrop & Performance`, `Companion Tests`, `Manual Rig Overrides`) collapsible by default.
- Set default performance mode to `60 fps` (remembering user choice in local storage).
- Refined touch SFX with matte neoprene contact/glide for dark synthetic musculature and brushed-titanium metallic glide for head petting, and fixed `bridgeOrigin` initialization order in browser mode.

## v1.0.0

- Initial public Windows release (Tauri v2 transparent Always-on-Top desktop overlay, 18-layer WebGL2 2.5D rig, full-body soft-muscle physics, VFX/SFX, Antigravity hooks & bridge, external skin pack support).
