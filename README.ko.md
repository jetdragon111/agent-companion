<p align="center">
  <img src="assets/cover.png" alt="Agent Companion" width="760">
</p>

<h1 align="center">Agent Companion</h1>

<p align="center">
  Windows용 인터랙티브 2.5D 데스크톱 컴패니언 오버레이입니다.<br>
  단독 데스크톱 위젯으로 쓰거나, AI 코딩 에이전트(Antigravity 연동 지원, 추후 확장 예정)의 작업 상태에 실시간으로 반응합니다.
</p>

<p align="center">
  <a href="../../releases/latest"><img src="https://img.shields.io/github/v/release/jetdragon111/agent-companion?label=Download%20Latest&style=for-the-badge&color=0ea5e9" alt="최신 버전 다운로드"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D6?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10/11">
  <a href="LICENSE"><img src="https://img.shields.io/badge/Code-MIT-22c55e?style=for-the-badge" alt="MIT License"></a>
  <a href="LICENSE-ASSETS"><img src="https://img.shields.io/badge/Art-CC%20BY--NC--SA%204.0-f59e0b?style=for-the-badge" alt="CC BY-NC-SA 4.0"></a>
</p>

<p align="center">
  <a href="README.md">English</a> | <b>한국어</b>
</p>

---

## 미리보기

<!--
대표 데모 영상:
GitHub Issue 또는 PR 작성란에 MP4 영상을 드래그 앤 드롭해 생성된
https://github.com/user-attachments/assets/... 링크를 아래 단독 줄에 붙여넣으면 플레이어로 표시됩니다.
-->

### 기본 내장 캐릭터

| Mecha-Shark | Quasar |
| :---: | :---: |
| <!-- <img src="assets/preview/mecha-shark.png" alt="Mecha-Shark" width="320"> --> **Mecha-Shark** | <!-- <img src="assets/preview/quasar.png" alt="Quasar" width="320"> --> **Quasar** |
| 소프트 머슬 물리 반응, 프로시저럴 슈트 질감, 18레이어 (`1752x2336`) | 가동식 날개·뿔, 묵직한 아머 물리 반응, 20레이어 (`1784x2240`) |

## 주요 특징

- **단독 위젯 & 에이전트 실시간 연동**: 바탕화면에서 쓰다듬고 찌르며 놀거나, 에이전트 상태(`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`)에 따라 자동으로 반응합니다.
- **가벼운 리소스 사용**: Windows 기준 약 220MB RAM (Tauri v2 + WebGL2), 상황에 따른 FPS 자동 조절, 유휴·숨김 시 CPU 사용량 0%에 근접합니다.
- **방해 없는 투명 오버레이**: 캐릭터 바깥의 투명 영역은 아래 창으로 클릭이 통과됩니다.
- **주변광 림 라이팅 & 사운드 반응**: 화면 주변 색상을 반영하는 림 라이팅과 시스템 음악/음성 반응 옵션을 지원합니다(사운드 반응 기본 꺼짐).
- **커스텀 스킨 핫 리로드**: 앱을 다시 빌드하지 않고 레이어 PNG 폴더만 넣어 즉시 외형을 바꿀 수 있습니다.

## 빠른 시작

1. [Releases](../../releases/latest)에서 **`Mecha-Shark-Companion-windows-x64-recommended.zip`**을 다운로드합니다.
2. 압축을 풀고 **`Mecha-Shark-Companion.exe`**를 실행합니다.
3. *(선택)* 시스템 트레이 아이콘 우클릭 > **Antigravity Global Hook**을 켜면 Antigravity와 자동 연동됩니다(Python 불필요).

> [!NOTE]
> 코드 서명이 없는 오픈소스 빌드입니다. 첫 실행 시 Windows SmartScreen 경고가 뜨면 **추가 정보 > 실행**을 누르거나 아래 개발자 섹션 안내대로 직접 빌드할 수 있습니다.

## 조작법

| 동작 | 조작 |
|---|---|
| 찌르기 · 문지르기 · 쓰다듬기 | 캐릭터 위에서 <kbd>클릭</kbd> / <kbd>드래그</kbd> |
| 시점 이동 (팬) | <kbd>우클릭 드래그</kbd>, <kbd>가운데 버튼 드래그</kbd>, <kbd>Ctrl</kbd> + <kbd>드래그</kbd>, 또는 HUD **시점 이동** |
| 확대 / 축소 | <kbd>마우스 휠</kbd> (**초기화**로 프리셋 복귀) |
| 창 이동 / 크기 조절 | <kbd>Shift</kbd> + <kbd>드래그</kbd> 또는 <kbd>Alt</kbd> + <kbd>드래그</kbd> / HUD **창 이동 / 크기** (또는 트레이 **창 이동/크기 잠금 해제**) |
| 단축키 | <kbd>H</kbd> HUD 열기/닫기, <kbd>1</kbd>-<kbd>9</kbd> 상태 미리보기, <kbd>Esc</kbd> 이동·팬 잠금 |

우측 상단 톱니(`⚙`)나 시스템 트레이에서 캐릭터(`Mecha-Shark` / `Quasar`), 언어(`EN` / `한국어`), 스킨, 카메라 구도, 효과음, FPS 제한, 주변광 림 라이팅, 시스템 사운드 반응, 모든 가상 데스크톱 표시 여부를 바꿀 수 있습니다.

## 커스텀 스킨

앱을 다시 빌드하지 않고 레이어 PNG를 교체할 수 있습니다.

1. 트레이 아이콘 우클릭 > **Character Variant** > **Open Skins Folder...** (`%APPDATA%\MechaSharkCompanion\skins\` 또는 포터블 `.exe` 옆 `./skins/`).
2. 대상 캐릭터 캔버스 크기에 맞춘 투명 RGBA PNG 폴더를 넣습니다 (Mecha-Shark `1752x2336`, Quasar `1784x2240`; 예: `skins/my-skin/torso_base.png`, 선택 `skin.json`: `{"label": "my-skin", "character": "mecha_shark"}`).
3. 실행 중인 앱이 파일 변경을 자동 감지해 즉시 반영하며, HUD 새로고침 아이콘 또는 트레이 **Reload Skins**로 수동 새로고침도 가능합니다.

원클릭 설치/삭제 도우미: [scripts/Install-Skin.bat](scripts/Install-Skin.bat), [scripts/Uninstall-Skin.bat](scripts/Uninstall-Skin.bat)

## 자주 묻는 질문 (FAQ)

<details>
<summary><b>메모리(RAM)와 CPU는 얼마나 사용하나요?</b></summary>

평상시 약 220MB 내외의 RAM을 사용합니다(초기 ~650MB에서 Rust 호스트 및 텍스처 크롭 최적화로 경량화). 유휴/숨김 상태에서는 프레임이 자동으로 내려가며, UI Automation·주변광·오디오 감시기는 미사용 시 완전히 휴면합니다.

</details>

<details>
<summary><b>Antigravity 없이도 사용할 수 있나요?</b></summary>

네, 별도 설정 없이 단독 2.5D 데스크톱 컴패니언으로 바로 사용할 수 있습니다. 키보드 <kbd>1</kbd>-<kbd>9</kbd>로 9가지 상태를 언제든 미리 볼 수 있고, 로컬 HTTP API로 다른 도구나 스크립트와 연동할 수도 있습니다.

</details>

---

> [!NOTE]
> **개발자 & AI 에이전트용 안내**: 로컬 HTTP/SSE API, 아키텍처 개요, 소스 빌드 및 구버전 실험 빌드는 아래 접기 메뉴를 펼쳐 확인하세요.

<details>
<summary><b>개발자 & 에이전트 연동 (Hook, 로컬 API, 아키텍처)</b></summary>

### Antigravity Global Hook & UIA 감시기
- 트레이에서 **Antigravity Global Hook**을 켜면 `~/.gemini/config/hooks.json`에 `Mecha-Shark-Companion.exe --hook` 항목을 자동 등록합니다(기존 파일은 `hooks.json.bak`으로 백업).
- 에이전트 턴이 진행 중일 때만 읽기 전용 Windows UI Automation 감시기가 동작해 실시간 응답 말풍선(`responding`)과 승인/선택 대기(`waiting`)를 표시하며, `idle` 상태에서는 완전히 휴면합니다.

### 로컬 HTTP / SSE API (`http://127.0.0.1:8765`)
로컬 오리진(`127.0.0.1`, `localhost`, `tauri.localhost`) 요청만 허용합니다. 추후 Codex나 외부 CLI/스크립트에서도 이 API로 컴패니언 상태를 직접 제어할 수 있습니다.

| 엔드포인트 | 설명 |
|---|---|
| `GET /api/health` | 상태 확인 및 현재 실행 정보 |
| `GET /api/state` | 현재 상태 스냅샷 (`state`, `seq`, 메시지, 도구 정보) |
| `POST /api/state` | 상태 업데이트 전송 (`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`) |
| `GET /api/events` | 실시간 상태 스트림 (Server-Sent Events) |

### 아키텍처 요약
- **프론트엔드 (`viewer/`)**: 무의존성 HTML/CSS/ES Modules + WebGL2 2.5D 변형 메시, 120Hz 고정 타임스텝 스프링 물리, 파티클 VFX.
- **데스크톱 호스트 (`src-tauri/`)**: Tauri v2 (Rust + Edge WebView2) 기반 투명 클릭 통과, 트레이/IPC, 스킨 감시기, 주변광 림 샘플러, WASAPI 루프백 오디오 반응, 범위 제한 UIA 감시기.
- **폴백 서버 (`bridge/`)**: 브라우저 단독 테스트용 Python 3 로컬 서버 (`python -X utf8 bridge/server.py --port 8765`).

</details>

<details>
<summary><b>소스에서 빌드 & 구버전 실험 빌드</b></summary>

### 필수 환경
Windows 10/11, Visual Studio C++ Build Tools, Rust (stable MSVC), Node.js 20+.

> 빌드 전 실행 중인 `Mecha-Shark-Companion.exe` (또는 `mecha-shark-companion.exe`) 프로세스를 먼저 종료해 주세요. 실행 중이면 Windows 파일 잠금으로 링크 단계에서 덮어쓰기가 실패할 수 있습니다.

```powershell
# Tauri v2 (주력 빌드, WebView2 + NSIS/MSI 설치 파일)
npm install
npm run build
```

브라우저 전용 개발 서버 (Python 3):

```powershell
python -X utf8 bridge/server.py --port 8765
# http://127.0.0.1:8765/viewer/
```

### 구버전 실험 빌드 (순수 Rust `wgpu` / DirectX 12)
**v1.2.2 기준 동결** (`Mecha-Shark-Companion-windows-x64-native-experimental.zip`). v1.3.0+ 주변광 림 라이팅·사운드 반응·멀티 캐릭터 리깅 고도화가 포함되어 있지 않으며, 환경에 따라 GPU 드라이버/DPI 이슈가 있을 수 있습니다.

```powershell
node scripts/stage_frontend.mjs
cargo build --release --manifest-path native/Cargo.toml
```

</details>

<details>
<summary><b>라이선스 & 크레딧</b></summary>

- **소스 코드** (`viewer/`, `src-tauri/src/`, `native/`, `bridge/`, `scripts/`): [MIT](LICENSE)
- **아트워크 및 아이콘** (`assets/`, `src-tauri/icons/`): [CC BY-NC-SA 4.0](LICENSE-ASSETS) (비상업적 이용)

자세한 내용은 [CREDITS.md](CREDITS.md)를 참고하세요.

</details>
