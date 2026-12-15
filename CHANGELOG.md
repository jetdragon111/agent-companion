# Changelog

All notable changes to Mecha-Shark Companion are documented in this file.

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
