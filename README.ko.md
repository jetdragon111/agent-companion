![Mecha-Shark Companion](assets/cover.png)

<p align="center">
  <a href="README.md">English</a> | <b>한국어</b>
</p>

Windows용 인터랙티브 2.5D 데스크톱 컴패니언 오버레이입니다. 투명 배경 클릭 통과를 지원하며 단독 위젯으로 쓰거나 Antigravity 에이전트 상태(`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`)에 연동해 동작시킬 수 있습니다.

## 다운로드

[Releases](../../releases)에서 최신 Windows 빌드를 받을 수 있습니다.

- **`Mecha-Shark-Companion-windows-x64-recommended.zip` (권장)**: Tauri v2 + Edge WebView2 빌드. 가장 안정적이며 주력으로 개발되는 기본 빌드입니다. 압축을 풀고 `Mecha-Shark-Companion.exe`를 실행하세요.
- **`Mecha-Shark-Companion-windows-x64-native-experimental.zip` (실험적)**: 순수 Rust (`wgpu` / DirectX 12) 단일 프로세스 빌드 (WebView2 미사용). v1.2.2 기준 동결된 실험적 빌드(v1.3.0 주변광 림 라이팅·사운드 반응·리깅 고도화 미포함)로, 환경에 따라 GPU 드라이버·DPI·입력 호환성 이슈가 있을 수 있습니다.

> 코드 서명이 없는 오픈소스 빌드입니다. 첫 실행 시 Windows SmartScreen 경고가 뜨면 **추가 정보 > 실행**을 누르거나 아래 안내대로 직접 빌드할 수 있습니다.

## 조작법

| 동작 | 조작 |
|---|---|
| 찌르기 · 문지르기 · 쓰다듬기 | 캐릭터 위에서 `클릭` / `드래그` |
| 시점 이동 (팬) | `우클릭 드래그`, `가운데 버튼 드래그`, `Ctrl + 드래그`, 또는 HUD **시점 이동** |
| 확대 / 축소 | `마우스 휠` (**초기화**로 프리셋 복귀) |
| 창 이동 / 크기 조절 | `Shift + 드래그` 또는 `Alt + 드래그` / HUD **창 이동 / 크기** (또는 트레이 **창 이동/크기 잠금 해제**) 토글 시 테두리 조절 |
| 단축키 | `H` HUD 열기/닫기, `1`-`9` 상태 미리보기, `Esc` 이동·팬 잠금 |

투명한 배경 영역은 아래 창으로 클릭이 통과됩니다. 우측 상단 톱니(`⚙`)나 시스템 트레이에서 캐릭터(`Mecha-Shark` / `Quasar`), 언어(`EN` / `한국어`), 스킨, 카메라 구도, 효과음, FPS 제한, 주변광 림 라이팅, 시스템 사운드 반응, 모든 가상 데스크톱 표시 여부를 바꿀 수 있습니다.

## 커스텀 스킨

앱을 다시 빌드하지 않고 레이어 PNG를 교체할 수 있습니다.

1. 트레이 아이콘 우클릭 > **Character Variant** > **Open Skins Folder...** (`%APPDATA%\MechaSharkCompanion\skins\` 또는 포터블 `.exe` 옆 `./skins/`).
2. 대상 캐릭터 캔버스 크기에 맞춘 투명 RGBA PNG 폴더를 넣습니다 (Mecha-Shark `1752x2336`, Quasar `1784x2240`; 예: `skins/my-skin/torso_base.png`, 선택 `skin.json`: `{"label": "my-skin", "character": "mecha_shark"}`).
3. 실행 중인 앱이 파일 변경을 자동 감지해 즉시 반영하며, HUD 새로고침 아이콘 또는 트레이 **Reload Skins**로 수동 새로고침도 가능합니다.

원클릭 스킨 팩 설치/삭제용 스크립트는 [scripts/Install-Skin.bat](scripts/Install-Skin.bat) 및 [scripts/Uninstall-Skin.bat](scripts/Uninstall-Skin.bat)에 포함되어 있습니다.

## Antigravity 연동 (선택)

트레이 메뉴에서 **Antigravity Global Hook**을 켜면 `~/.gemini/config/hooks.json`에 `Mecha-Shark-Companion.exe --hook` 항목을 자동 등록합니다(기존 파일은 `hooks.json.bak`으로 백업, Python 불필요).

에이전트 턴이 진행 중일 때만 읽기 전용 Windows UI Automation 감시기가 동작해 실시간 응답 말풍선(`responding`)과 승인/선택 대기(`waiting`)를 표시하며, `idle` 상태에서는 완전히 휴면합니다. 로컬 HTTP/SSE API(`http://127.0.0.1:8765`, `/api/health`, `/api/state`, `/api/events`)도 함께 제공됩니다.

## 소스에서 빌드

필수 환경: Windows 10/11, Visual Studio C++ Build Tools, Rust (stable MSVC), Node.js 20+.

> 빌드 전 실행 중인 `Mecha-Shark-Companion.exe` (또는 `mecha-shark-companion.exe`) 프로세스를 먼저 종료해 주세요. 실행 중이면 Windows 파일 잠금으로 링크 단계에서 덮어쓰기가 실패할 수 있습니다.

```powershell
# Tauri v2 (권장, WebView2 + NSIS/MSI 설치 파일)
npm install
npm run build

# 순수 Rust wgpu 네이티브 오버레이 (실험적 / v1.2.2 동결)
node scripts/stage_frontend.mjs
cargo build --release --manifest-path native/Cargo.toml
```

브라우저 전용 개발 서버 (Python 3):

```powershell
python -X utf8 bridge/server.py --port 8765
# http://127.0.0.1:8765/viewer/
```

## 라이선스

- **소스 코드** (`viewer/`, `src-tauri/src/`, `native/`, `bridge/`, `scripts/`): [MIT](LICENSE)
- **아트워크 및 아이콘** (`assets/`, `src-tauri/icons/`): [CC BY-NC-SA 4.0](LICENSE-ASSETS)

자세한 내용은 [CREDITS.md](CREDITS.md)를 참고하세요.
