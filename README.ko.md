<p align="center">
  <img src="assets/cover.png" alt="Agent Companion" width="760">
</p>

<p align="center">
  바탕화면에 띄워두는 Windows용 2.5D 데스크톱 컴패니언입니다.<br>
  투명 클릭 통과 오버레이로 단독 실행할 수 있고, Antigravity와 Codex 같은 AI 에이전트와 연동하면 작업 상태에 따라 실시간으로 반응합니다.
</p>

<p align="center">
  <a href="../../releases/latest"><img src="https://img.shields.io/github/v/release/jetdragon111/agent-companion?label=Download%20Latest&style=for-the-badge&color=0ea5e9" alt="최신 버전 다운로드"></a>
</p>

<p align="center">
  <a href="README.md">English</a> | <b>한국어</b>
</p>

## 미리보기

<p align="center">
  <img src="assets/preview/demo_antigravity.webp" width="760" alt="Antigravity 실시간 상태 연동 데모">
</p>

<details>
<summary><b>인터랙션 및 상태별 동작 보기 (10개 클립)</b></summary>

<table>
  <tr>
    <td align="center"><img src="assets/preview/01_head_pat.webp" width="220" alt="머리 쓰다듬기"></td>
    <td align="center"><img src="assets/preview/02_touch_arm_chest_abs.webp" width="220" alt="찌르기 및 문지르기"></td>
    <td align="center"><img src="assets/preview/03_sleep_and_wake.webp" width="220" alt="졸림 및 수면"></td>
  </tr>
  <tr>
    <td align="center">머리 쓰다듬기</td>
    <td align="center">찌르기 · 문지르기</td>
    <td align="center">졸림 · 수면 · 기상</td>
  </tr>
</table>

<table>
  <tr>
    <td align="center"><img src="assets/preview/04_thinking.webp" width="220" alt="생각 중"></td>
    <td align="center"><img src="assets/preview/05_working.webp" width="220" alt="작업 중"></td>
    <td align="center"><img src="assets/preview/06_waiting_confirmation.webp" width="220" alt="확인 대기"></td>
  </tr>
  <tr>
    <td align="center">생각 중</td>
    <td align="center">작업 중</td>
    <td align="center">확인 대기</td>
  </tr>
</table>

<table>
  <tr>
    <td align="center"><img src="assets/preview/07_reporting.webp" width="170" alt="응답 중"></td>
    <td align="center"><img src="assets/preview/08_completed_proud.webp" width="170" alt="작업 완료"></td>
    <td align="center"><img src="assets/preview/10_overheat_steam_sparks.webp" width="170" alt="과열"></td>
    <td align="center"><img src="assets/preview/09_error_glitch.webp" width="170" alt="오류 발생"></td>
  </tr>
  <tr>
    <td align="center">응답 중</td>
    <td align="center">작업 완료</td>
    <td align="center">장시간 작업 과열</td>
    <td align="center">오류 발생</td>
  </tr>
</table>

</details>

### 기본 캐릭터

- **Mecha-Shark**: 검은색 인공 근육이 돋보이는 듬직한 메카 샤크입니다.
- **Quasar**: 평범한 일상을 찾아 먼 미래에서 온, 차분한 하얀 기계 드래곤입니다.

## 주요 기능

- **마우스 인터랙션 및 에이전트 연동**: 바탕화면에서 쓰다듬거나 찌르면 바로 반응하고, Antigravity와 OpenAI Codex(Desktop App 및 CLI)에 연동하면 9가지 상태(`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`)에 맞춰 표정과 동작이 바뀝니다.
- **전체화면 자동 숨김 및 테두리 숨기기**: 같은 모니터에서 영상·게임이 전체화면이 되면 자동으로 화면 테두리로 숨고(빠른 숨기기 버튼 또는 선택형 `Ctrl+Alt+H` 단축키로 수동 전환 가능), 자동/수동별로 **완전 숨김**(GPU 0% 절전 + 가장자리 상태 바)과 **부분 숨김**(노출량 조절 + 중요 알림 시 표시) 방식을 고를 수 있습니다.
- **낮은 리소스 점유**: Windows 기준 평상시 약 190~220MB RAM을 사용하며(선택 기능인 파괴 모드 활성 시 약 250~310MB), 유휴 상태이거나 창이 가려지면 자동으로 프레임과 백그라운드 작업을 줄입니다.
- **투명 클릭 통과**: 캐릭터 바깥의 투명한 영역을 클릭하면 뒤에 있는 창으로 입력이 그대로 전달됩니다.
- **화면 빛 반사 및 사운드 연동**: 화면 주변 색상을 캐릭터 테두리에 자연스럽게 반사하는 기능과, 시스템 음악·음성에 연동하는 옵션을 지원합니다(사운드 연동은 기본 꺼짐).
- **커스텀 스킨**: 앱을 다시 빌드하지 않고도 투명 PNG/WebP 레이어 폴더만 넣으면 외형을 바로 바꿀 수 있습니다.
- **업데이트 알림**: 실행 시 GitHub Releases에서 새 버전 여부만 가볍게 확인해 말풍선과 설정창으로 알려주며, 클릭하면 릴리즈 페이지를 열어 수동 다운로드할 수 있습니다(자동 다운로드/실행 없음).

<details>
<summary><b>파괴 모드 (선택 기능)</b></summary>

<br>

<p align="center">
  <img src="assets/preview/destruction_mode.webp" width="320" alt="Mecha-Shark 파괴 모드 미리보기">
</p>

**Mecha-Shark**에서 선택적으로 사용할 수 있는 2.5D 기계 파괴 샌드박스입니다(`Agent-Companion-Destruction-windows-x64.zip`). **기본값은 꺼짐**이며(HUD > **파괴 모드**에서 켜기 전까지 추가 VRAM 0MB), **전체 수리** 버튼(또는 <kbd>R</kbd>) 한 번으로 언제든 원상 복구할 수 있습니다.

- **6종 도구 및 손 모드**: 접기·드래그가 가능한 플로팅 툴바에서 일반 상호작용(`손`)과 `해머`, `레이저`, `레일건`, `전기 충격`, `화염방사기`, `점착 폭탄`을 전환합니다.
- **물리적 방어 및 자가 수습**: 위협이 다가오면 3단 높이로 팔을 들어 직접 막고, 눈 손상이나 졸림·수면 상태에 따라 반응이 달라지며, 점착 폭탄을 떼어내거나 불을 끄고 오일 누출 부위를 막는 등 스스로 대응합니다.
- **다층 기계 손상**: 외장을 파손하면 내부 기계 구조가 드러나고, 부위별 합선·화재·오일 누출, 팔·다리·꼬리·머리 절단 및 노출 배선·호스 물리 효과가 적용됩니다.

</details>

## 설치 및 실행

1. [Releases](../../releases/latest)에서 **`Agent-Companion-windows-x64.zip`**(가벼운 컴패니언 전용 Lite 에디션) 또는 **`Agent-Companion-Destruction-windows-x64.zip`**(Mecha-Shark 전용 선택형 2.5D 파괴 모드 포함 Full 에디션)을 받습니다.
2. 압축을 풀고 **`Agent-Companion.exe`**를 실행합니다.
3. Antigravity와 Codex는 로그 감시로 자동 연동됩니다. 즉시 반응/승인 알림까지 원하면 <kbd>H</kbd> 키(또는 우측 상단 톱니) > **에이전트 연동 · 시스템**에서 **Antigravity 전역 훅** 및/또는 **Codex 전역 훅**을 선택적으로 켤 수 있습니다(Python 불필요).

코드 서명이 없는 오픈소스 빌드라 첫 실행 시 Windows SmartScreen 경고가 뜰 수 있습니다. 이 경우 **추가 정보 > 실행**을 누르거나 아래 안내대로 직접 빌드해 사용하시면 됩니다.

## 조작법

| 동작 | 조작 |
|---|---|
| 찌르기 · 문지르기 · 쓰다듬기 | 캐릭터 위에서 <kbd>클릭</kbd> / <kbd>드래그</kbd> |
| 시점 이동 (팬) | <kbd>우클릭 드래그</kbd>, <kbd>가운데 버튼 드래그</kbd>, 또는 <kbd>Ctrl</kbd> + <kbd>드래그</kbd> |
| 확대 / 축소 | <kbd>마우스 휠</kbd> (**초기화**로 프리셋 복귀) |
| 창 이동 / 크기 조절 | <kbd>Shift</kbd> + <kbd>드래그</kbd> 또는 <kbd>Alt</kbd> + <kbd>드래그</kbd> / HUD **창 이동 / 크기** (또는 트레이 **창 이동/크기 잠금 해제**) |
| 숨기기 / 복귀 | 톱니 옆 빠른 숨기기 버튼(또는 선택형 전역 단축키 <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>H</kbd>) / 가장자리 상태 바나 캐릭터 클릭으로 복귀 |
| 단축키 | <kbd>H</kbd> HUD 열기/닫기, <kbd>1</kbd>-<kbd>9</kbd> 상태 미리보기, <kbd>Esc</kbd> 창 이동 잠금 / 설정창 닫기, 마우스 뒤로가기 / <kbd>Alt</kbd>+<kbd>←</kbd> 뒤로가기 |

우측 상단 톱니(`⚙` / <kbd>H</kbd>) 메뉴의 카테고리별 설정 페이지에서 캐릭터(`Mecha-Shark` / `Quasar`), 언어(`EN` / `한국어`), HUD 테마(`라이트` / `다크`), 스킨, 카메라 구도, 숨기기 설정(전체화면 자동 숨김, 완전/부분 숨김 방식, `Ctrl+Alt+H` 단축키), 효과음, FPS 모드(`30 절전` / `60 fps` / `120 자동`), 화면 빛 반사, 사운드 연동, 전역 훅, 자동 실행/가상 데스크톱 표시, 업데이트 확인을 설정할 수 있습니다. 시스템 트레이 우클릭 메뉴는 복구용 기본 동작(`Toggle HUD`, `Hide / Show Companion`, `Unlock Move & Resize`, `Reset Position & Size`, `Quit`)을 제공합니다.

## 커스텀 스킨

1. HUD(`⚙` / <kbd>H</kbd>) > **캐릭터 · 화면** > **캐릭터 스킨**의 폴더 아이콘을 눌러 스킨 폴더를 엽니다 (`%APPDATA%\AgentCompanion\skins\` 또는 포터블 `.exe` 옆 `./skins/`).
2. 대상 캐릭터 캔버스 크기에 맞춘 투명 RGBA PNG 또는 WebP 폴더를 넣습니다 (Mecha-Shark `1752x2336`, Quasar `1784x2240`; 예: `skins/my-skin/torso_base.png` 또는 `.webp`, 선택 `skin.json`: `{"label": "my-skin", "character": "mecha_shark"}`).
3. 실행 중인 앱이 파일 변경을 감지해 바로 반영하며, HUD 새로고침 아이콘으로 수동 새로고침도 가능합니다.

원클릭 설치/삭제 스크립트는 [scripts/Install-Skin.bat](scripts/Install-Skin.bat)과 [scripts/Uninstall-Skin.bat](scripts/Uninstall-Skin.bat)에 포함되어 있습니다.

## FAQ

<details>
<summary><b>메모리나 CPU를 많이 쓰나요?</b></summary>

평상시 약 190~220MB 정도의 RAM을 사용합니다(Lite 에디션 및 파괴 모드 꺼짐 기준; Full 에디션에서 파괴 모드 사용 시 약 250~310MB). 유휴 상태이거나 창이 숨겨진 동안에는 프레임이 자동으로 내려가고, 선택 기능(UI Automation, 주변광, 사운드 반응)도 쓰지 않을 때는 대기 상태를 유지합니다.

</details>

<details>
<summary><b>Antigravity나 Codex 없이도 쓸 수 있나요?</b></summary>

네, 별도 연동 없이 바탕화면 캐릭터 위젯으로 바로 쓸 수 있습니다. 키보드 <kbd>1</kbd>-<kbd>9</kbd>로 9가지 상태를 직접 확인할 수 있고, 로컬 HTTP API로 다른 도구나 스크립트와 연결하는 것도 가능합니다.

</details>

## 개발자 안내

<details>
<summary><b>에이전트 연동 · 로컬 API · 아키텍처</b></summary>

### Antigravity 및 Codex 전역 훅 · 로그 감시기 · UIA
- HUD의 **에이전트 연동 · 시스템 > Antigravity 전역 훅**을 켜면 `~/.gemini/config/hooks.json`에 `Agent-Companion.exe --hook` 항목이 등록되며, 기존 파일은 `hooks.json.bak`으로 백업됩니다. Antigravity 턴이 진행 중일 때만 읽기 전용 Windows UI Automation 감시기가 동작해 실시간 응답 말풍선(`responding`)과 승인/선택 대기(`waiting`)를 표시하고, 유휴 상태에서는 CPU 0%로 대기합니다.
- HUD의 **에이전트 연동 · 시스템 > Codex 전역 훅**을 켜면 `~/.codex/hooks.json`에 비동기(`async: true`) `Agent-Companion.exe --hook-codex` 항목이 안전하게 병합되며, `~/.codex/sessions/**/rollout-*.jsonl` 감시기와 함께 중간 안내(commentary), 도구 상태, 승인 대기, 최종 응답을 실시간으로 반영합니다.
- 두 에이전트를 동시에 켜두면 최근 활성 에이전트 우선(Last-Active-Wins) 규칙으로 작업 중인 에이전트의 상태를 보호합니다. 전체 상태 전환 구조는 [docs/STATE_BRIDGE.md](docs/STATE_BRIDGE.md)를 참고하세요.

### 로컬 HTTP / SSE API (`http://127.0.0.1:8765`)
로컬 오리진(`127.0.0.1`, `localhost`, `tauri.localhost`) 요청만 허용합니다. 외부 에이전트나 CLI 스크립트에서도 아래 API로 상태를 직접 제어할 수 있습니다.

| 엔드포인트 | 설명 |
|---|---|
| `GET /api/health` | 상태 확인 및 실행 정보 |
| `GET /api/state` | 현재 상태 스냅샷 (`state`, `seq`, 말풍선, 도구 정보) |
| `POST /api/state` | 상태 업데이트 전송 (`idle`, `drowsy`, `sleeping`, `thinking`, `working`, `waiting`, `responding`, `done`, `error`) |
| `GET /api/events` | 실시간 상태 스트림 (Server-Sent Events) |

### 아키텍처
- **프론트엔드 (`viewer/`)**: 무의존성 HTML/CSS/ES Modules + WebGL2 2.5D 변형 메시, 120 Hz 고정 타임스텝 스프링 물리, 파티클 VFX.
- **데스크톱 호스트 (`src-tauri/`)**: Tauri v2 (Rust + Edge WebView2) 기반 투명 클릭 통과, 트레이/IPC, 스킨 감시기, 주변광 림 샘플러, WASAPI 루프백 사운드 반응, 범위 제한 UIA 감시기.
- **폴백 서버 (`bridge/`)**: 브라우저 단독 테스트용 Python 3 로컬 서버 (`python -X utf8 bridge/server.py --port 8765`).

</details>

<details>
<summary><b>소스에서 빌드</b></summary>

### 필수 환경
Windows 10/11, Visual Studio C++ Build Tools, Rust (stable MSVC), Node.js 20+.

빌드 전 실행 중인 `Agent-Companion.exe` (또는 `agent-companion.exe`) 프로세스를 먼저 종료해 주세요. 실행 중이면 Windows 파일 잠금 때문에 링크 단계에서 덮어쓰기가 실패할 수 있습니다.

```powershell
# Tauri v2 Full 에디션 (WebView2 + NSIS/MSI 설치 파일, 선택형 파괴 모드 포함)
npm install
npm run build

# Tauri v2 Lite 에디션 (컴패니언 전용, 파괴 모드 모듈 및 에셋 제외)
npm run build:lite
```

브라우저 전용 개발 서버 (Python 3):

```powershell
python -X utf8 bridge/server.py --port 8765
# http://127.0.0.1:8765/viewer/
```

</details>

<details>
<summary><b>라이선스 및 크레딧</b></summary>

- **소스 코드** (`viewer/`, `src-tauri/src/`, `bridge/`, `scripts/`): [MIT](LICENSE)
- **아트워크 및 아이콘** (`assets/`, `src-tauri/icons/`): [CC BY-NC-SA 4.0](LICENSE-ASSETS) (비상업적 이용)

자세한 내용은 [CREDITS.md](CREDITS.md)를 참고하세요.

</details>
