# Antigravity Context Monitor

> Real-time context window monitor sidecar for **Google Antigravity** — track **1M / 200K** (or custom-configured) token usage, `/compact` checkpoints, and per-category token breakdown with **zero model token consumption**.

![Node.js](https://img.shields.io/badge/Node.js-18.16%2B-339933?logo=node.js&logoColor=white)
![Zero Token Cost](https://img.shields.io/badge/Model%20Token%20Cost-0-brightgreen)
![i18n](https://img.shields.io/badge/UI-EN%20%2F%20%ED%95%9C%EA%B5%AD%EC%96%B4-blue)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

![Antigravity Context Monitor — Dark & Light Themes](./assets/preview.png)

> **Disclaimer:** Not affiliated with Google. This is an independent community sidecar for Google Antigravity.

---

## Features

- **Zero Model Token Consumption**: Reads Antigravity's local `transcript.jsonl` logs directly in the background — no extra LLM calls, no extra quota burn.
- **Minimalist 2-Card UI & Dual Gauges**:
  - **Max Full Window** (default `1,000,000` tokens): Tracks physical maximum capacity.
  - **Recommended Sweet Spot** (default `200,000` tokens): Highlights the practical threshold to help avoid long-context pricing/quota tiers, KV cache expiry spikes, and mid-context recall degradation ("Lost in the Middle").
  - Click-to-expand inline help panels (`?`) designed for narrow Aux Panes without overlay clipping.
- **Clickable `/compact` Status Badge**: When active usage reaches `≥ 85%` of the sweet spot, the header status badge becomes a clickable `📋 /compact` copy button (Clipboard API with textarea fallback) with instant `✓ Copied!` / `✓ 복사됨!` confirmation.
- **Automatic Top-Level Session Tracking**: Follows the active Antigravity conversation automatically via `window.sidecar.conversationId` (and when falling back to `~/.gemini/antigravity/brain/`, filters strictly to top-level conversations returned by Antigravity's `ConversationService/ListConversations` API so background subagents/swarm workers never hijack tracking).
- **`/compact` Checkpoint Aware**: Automatically detects compaction checkpoints and resets active context counters while displaying total compaction count.
- **Stacked Token Breakdown & Measured Cache Hit**:
  - 4-color 100% stacked horizontal bar + fixed-order vertical list (**System / Summary**, **Your Prompts**, **Model / Reasoning**, **Tools / Logs**) with tabular numerals and an `Exact` / `Est.` indicator (`isExact`).
  - Displays measured prompt `Cache Hit %` (`cacheHitPct`) whenever API cache-read counts are present.
  - Compact card footer with relative update time (exact timestamp on hover) and manual refresh button (`↻`).
- **Auto Language Detection (`EN` / `한국어`) & Light/Dark Contrast**: Detects browser locale automatically with a one-click toggle persisted in `localStorage`, and adapts semantic badge/bar colors for both dark and light themes.
- **Self-Contained, Safe & Lightweight**:
  - Zero external runtime or CDN dependencies (self-contained inline CSS).
  - Authenticated `POST /api/stats` endpoint (`X-Sidecar-Token` via `window.sidecar.fetch`) with minimal payload exposure.
  - Strict lowercase UUID + canonical (`realpath`) path validation to block path traversal and symlink/junction escapes.
  - Incremental byte-offset transcript parsing with truncation/replacement reset.

---

## Status Thresholds (Recommended Sweet Spot)

| Usage (vs. Sweet Spot) | Status Badge | Recommendation |
| :--- | :--- | :--- |
| **< 55%** | 🟢 `Optimal` / `쾌적` | Plenty of headroom |
| **55% – 85%** | 🟡 `Caution` / `주의` | Context is growing; monitor tool outputs |
| **≥ 85%** | 🔴 `📋 /compact` *(clickable)* | Click badge to copy `/compact` and reset active window |

---

## Installation

### Prerequisites
- [Google Antigravity](https://antigravity.google/) installed (`sidecar_sdk` is bundled by Antigravity — no `npm install` needed)
- Node.js 18.16+ (required for `URLSearchParams.size` used by `sidecar_sdk`)

### macOS / Linux
```bash
git clone https://github.com/kang987654/antigravity-context-monitor.git \
  ~/.gemini/config/sidecars/context-monitor
```

### Windows (PowerShell)
```powershell
git clone https://github.com/kang987654/antigravity-context-monitor.git `
  "$env:USERPROFILE\.gemini\config\sidecars\context-monitor"
```

After cloning, restart Antigravity (or reload sidecars). You may need to enable or open **Context Monitor** from Antigravity's **Aux Pane** / sidecar panel.

---

## Configuration (Optional)

You can override the default token thresholds via shell/process environment variables (values must be positive finite integers; invalid or non-positive values fall back to defaults):

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CONTEXT_MONITOR_MAX_LIMIT` | `1000000` | Physical max context window (1M) |
| `CONTEXT_MONITOR_REC_LIMIT` | `200000` | Recommended sweet-spot threshold (200K) |
| `CONTEXT_MONITOR_BASE_TOKENS` | `12000` | Baseline system prompt token estimate |

The UI labels, subtexts, and inline help panels automatically reflect custom configured limits.

---

## How It Works

1. Antigravity launches `server.mjs` as a local loopback (`127.0.0.1`) sidecar defined in `sidecar.json`.
2. The UI polls authenticated `POST /api/stats` every `2.5s` (sending `window.sidecar.conversationId`) via a non-overlapping `setTimeout` chain and automatically pauses when the panel is hidden (`document.hidden`).
3. The backend:
   - Fetches top-level conversation IDs asynchronously (stale-while-revalidate with a `1.5s` timeout and cooldown) via Antigravity's local Language Server `product.v1.ConversationService/ListConversations` API strictly to filter out background subagents and swarm workers during auto-tracking.
   - Resolves the active conversation's `~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript.jsonl` (validated via strict UUID + `realpath` canonical prefix check); if no `conversationId` is provided, selects the most recent top-level session while excluding background subagents/swarm workers.
   - Incrementally parses newly appended bytes from `transcript.jsonl`, resetting at the latest `/compact` checkpoint (or on file truncation/replacement).

### Token Estimation Caveats
- When API-reported token counts (`input_tokens`, `cache_read_tokens`, `output_tokens`) are present after the latest checkpoint, the total uses the exact reported sum (`isExact: true`) and scales the non-system category estimates proportionally.
- `transcript.jsonl` entries may contain `truncated_fields` for oversized payloads, so fallback character-based estimates (`isExact: false`) and `/compact` checkpoint summary sizes are approximate.
- Model `thinking` blocks are not separately counted in the category breakdown.

---

## Project Structure

```text
antigravity-context-monitor/
├── assets/
│   ├── preview.png         # Dark & Light UI preview for README
│   └── social-preview.png  # GitHub repository social preview banner
├── server.mjs              # Sidecar HTTP API + self-contained Web UI (zero external deps)
├── sidecar.json            # Antigravity sidecar manifest & Aux Pane view config
├── .gitignore
├── README.md
└── LICENSE
```

---

## License

MIT License — see [LICENSE](./LICENSE) for details.

---

## 한국어 요약

**Antigravity Context Monitor**는 Google Antigravity의 실시간 컨텍스트 토큰 사용량을 **모델 토큰 소모 0**으로 감시하는 비공식 커뮤니티 사이드카(Sidecar)입니다 (Google과 무관함).

- **핵심 기능**: 미니멀 2카드 UI, 전체 한도(기본 1M) 및 실전 쾌적 구간(기본 200K) 듀얼 게이지(환경변수 커스터마이징 지원), 85% 이상 시 클릭 복사형 `📋 /compact` 상태 뱃지, 서브에이전트 제외 최상위 대화 자동 추적, `/compact` 체크포인트 자동 리셋, 4색 스택 바 + 고정 순서 영역별 토큰 점유율(`실측`/`추정` 칩 및 API 실측 캐시 히트율 표시), 클릭 확장형 인라인 도움말, 상대 시간 + 수동 새로고침(`↻`), 한·영 자동 감지 및 라이트/다크 테마 대비 지원
- **설치 방법**: 위 Installation 명령어로 `~/.gemini/config/sidecars/context-monitor` 경로에 클론한 뒤 Antigravity를 재시작하고, 보조 패널(Aux Pane) 또는 사이드카 패널에서 **Context Monitor**를 활성화/열어 사용하세요.
