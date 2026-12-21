# Kế hoạch chuyển T-Router sang Rust

- Trạng thái: draft
- Ngày tạo: 2026-12-20
- Ngày rà soát: 2026-12-21
- Phạm vi: toàn bộ runtime của repo (`t-router` gateway + dashboard, `cli/`, MITM, tray)
- Nguồn phân tích: MCP `rust-anything-repo` (`analyze --whole-app`, `obligations`) + khảo sát source
- Lưu ý: số liệu snapshot working tree ngày 2026-12-21 (base git HEAD `f0c2a90b`, gồm thay đổi chưa commit của `combos/page.js` và `.gitignore`), sẽ lệch khi code thay đổi; refresh trước mỗi phase.

## 1. Hiện trạng

### 1.1 Quy mô

| Khu vực | File JS/TS (working tree) | LOC (working tree) |
|---|---:|---:|
| `open-sse/` (routing/translation engine) | 553 | 91,827 |
| `src/` (tổng `src/`, gồm thư mục con + 3 file root) | 719 | 126,208 |
| — `src/app/` | 357 | 69,503 |
| — trong đó `src/app/api/` | 226 | 24,264 |
| — trong đó `src/app/(dashboard)/` | 116 | 43,654 |
| — `src/lib/` | 191 | 27,815 |
| — `src/shared/` | 109 | 16,960 |
| — `src/sse/` | 30 | 7,185 |
| — `src/mitm/` | 17 | 3,581 |
| — khác trong `src/` (`store/`, `i18n/`, `models/`, 3 file root) | 15 | 1,164 |
| `cli/` (launcher/tray) | 38 | 9,635 |
| Khác (`scripts/`, `gitbook/`, config root, `public/sw.js`, packaging) | 34 | 4,094 |
| **Tổng raw source (tracked + working tree, không gồm tests)** | **1,344** | **231,764** |
| `tests/` (file JS test — riêng, không tính vào tổng source) | 647 | 89,529 |

Các dòng bắt đầu bằng `—` là breakdown của `src/`, không cộng thêm vào tổng; `tests/` tách riêng khỏi raw source.

Đo lại từ repo root: `git ls-files | grep -E '\.(js|jsx|ts|tsx|mjs|cjs)$' | grep -v '^tests/' | xargs wc -l | grep -v ' total$' | awk '{s+=$1} END {print s}'`; đếm file dùng cùng pipeline với `wc -l` thay cho `awk`.

- Trong 3 khu vực runtime chính (`open-sse` + `src` + `cli`): 1,310 file, 227,670 LOC.
- **MCP analyzed snapshot (working tree, 2026-12-21) là chỉ số riêng, không cộng với bảng trên**: 1,328 source files, 184,141 LOC; 657 test files theo cách đếm của MCP (git có 647 file JS/TS trong `tests/`).
  - Chênh với raw working tree: 231,764 − 184,141 = 47,623 LOC (~47.6k); nếu chỉ so 3 khu vực runtime chính: 227,670 − 184,141 = 43,529 LOC (~43.5k).
 - Nguyên nhân có khả năng: 180 parse error (phần lớn là JSX nằm trong file `.js`, tập trung dashboard/shared components) khiến analyzer không tính đủ LOC, cộng với tập file kiểm đếm khác nhau (1,344 raw JS/TS vs 1,328 MCP); chưa reconcile chính xác từng file từ summary MCP. Không dùng `loc` của MCP làm tổng LOC repo.

- 220 API routes: 25 route `/v1` + `/v1beta` (23 `v1`, gồm `src/app/api/v1/route.js` re-export models; 2 `v1beta`), 195 route management.
- Dashboard: 28 page, 116 file JS; 53 file trong `src/shared/components/`, 57 file component trong các thư mục `components/` của dashboard, 89 file `'use client'`.
- Engine: 157 file trong `open-sse/providers/registry/` (gồm `index.js` + 156 file định nghĩa provider); 69 file trong `open-sse/executors/` (49 file top-level + 20 file trong 4 subdir: `chatgpt-web`, `deepseek-web`, `gemini-web`, `muse-web`); 56 file trong `open-sse/translator/` (12 request, 10 response, 17 concerns, 5 formats, 6 schema, còn lại index/webTools/errors).
- SQLite schema v9 (`src/lib/db/schema.js`), WAL; `DATA_DIR/db/data.sqlite`, mặc định `~/.trouter/db/data.sqlite` (`DATA_DIR` env override, có fallback Windows trong `src/lib/dataDir.js`).
- Next config hiện tại: `output: "standalone"` (`next.config.mjs`), không phải static export. `custom-server.js` chạy standalone `server.js` nếu có, nếu không thì fallback `next start`; cần build trước khi dùng làm server cho `app_record`.

### 1.2 Kết quả MCP

- 301 units: 187 `ready`, 105 `caution`, 7 `blocked`, 2 `keep` (snapshot 2026-12-21).
- Wave: 0=73, 1=5, 2=145, 3=49, 4=20, 5=4, 6=5.
- 7 unit blocked vì analyzer gắn rủi ro high-severity (dynamic-code, dynamic-regex, string-offsets, regex-syntax; một số unit thêm date-parsing/intl/dynamic-typing; kèm shared-state/async):
  `cli/cli.js`, `cli/scripts/`, `cli/src/cli/tray/`, `custom-server.js`, `open-sse/`, `scripts/`, `src/lib/pxpipe/`.
- 2 unit keep: `src/shared/components/`, `src/shared/hooks/` (UI).
- 180 parse errors: khớp với pattern JSX nằm trong file `.js`; repo có 0 file `.jsx`/`.tsx`, 127 file import React, 131 file chứa JSX; ví dụ `src/app/(dashboard)/dashboard/combos/page.js` có JSX và unit tương ứng bị `parse_errors: 1`. Analyzer không xuất thông báo lỗi parse chi tiết, nên đây là kết luận từ phân bố + kiểm tra file, không phải log lỗi trực tiếp.
  - `src/shared/components/`: 46
  - `src/app/(dashboard)/dashboard/cli-tools/components/`: 23
  - `src/app/(dashboard)/dashboard/providers/[id]/`: 13
  - `src/app/(dashboard)/dashboard/usage/components/`: 9
  - Các component khác: phần còn lại
- Hệ quả: `ui_files: 0`; dashboard scope (175 file, 38 units) có 0 ready / 36 caution / 2 keep. MCP unit map chỉ đáng tin cho backend (`src/app/api/**`: 212 units, 165 ready, 47 caution, 0 blocked), không dùng cho UI.
- Obligations (snapshot 2026-12-21): 4,836 exports (partial), 155 env (partial), 990 error-path (partial); command/flag `unknown` (240 site không enumerate được), route `unknown` (552 site không enumerate được), đều bắt đầu từ `cli/cli.js:1`.
- Cảnh báo môi trường: `.nvmrc` yêu cầu Node 22.23.4, máy đang chạy Node 24.18.0. Rust toolchain hiện có: rustc/cargo 1.100.1.
- Rủi ro JS semantics trong unit `open-sse/` (high-severity, MCP snapshot 2026-12-21): 900 string-offsets, 423 regex-syntax, 271 date-parsing, 27 dynamic-regex, 25 intl, 5 dynamic-code.

### 1.3 Độ tin cậy của tài liệu

- Đã kiểm chứng trực tiếp từ source: raw JS/TS 1,344 file / 231,764 LOC working tree (không gồm tests); tests 647 file / 89,529 LOC riêng; 220 API route (25 `/v1`+`/v1beta`, 195 management), 28 dashboard page, cấu trúc provider/executor/translator, schema v9 + đường dẫn DB, Node version, Rust version, `next.config.mjs`.
- Đã kiểm chứng từ MCP: 301 units, status/wave, blocked/keep list, scope API vs dashboard, 180 parse errors, obligations counts; MCP analyzed `loc` 184,141 được ghi thành chỉ số riêng, không phải tổng LOC repo.
- Chưa xác nhận tuyệt đối: nguyên nhân từng parse error (analyzer không in message; JSX-in-`.js` là suy luận có bằng chứng); chưa reconcile chính xác chênh lệch LOC giữa raw working tree (231.8k) và MCP analyzed (184.1k); tính khả thi static export của dashboard chưa POC; timeline là ước lượng tương đối, không phải cam kết.
- Các con số MCP phụ thuộc working tree đang thay đổi; mọi quyết định cutover phải dùng `analyze`/`obligations` chạy lại tại thời điểm đó.

### 1.4 Dependency chính và crate thay thế

| Node dependency | Rust |
|---|---|
| `next` (~180 units) | Axum cho server; Leptos/Dioxus cho UI |
| `better-sqlite3`, `sql.js` | `rusqlite` hoặc `sqlx` |
| `undici` | `reqwest` / `hyper` (rustls, HTTP/2 pool) |
| `wreq-js` (devDependency, lazy runtime) | Rust crate `wreq` (BoringSSL; JA3/JA4 + HTTP/2 fingerprint; `reqwest` không thay được) |
| `@node-saml/node-saml` | `samael` hoặc `xmlsec`/`libxmlsec1` (cần spike vì maturity thấp hơn Node) |
| `jose` | `jsonwebtoken` |
| `bcryptjs` | `bcrypt` / `argon2` |
| `ajv` | `jsonschema` |
| `uuid` | `uuid` |
| `socks-proxy-agent` | `reqwest` feature `socks` |
| `node-forge` | `rustls` + `rcgen` |
| `node-machine-id` | `machine-uid` hoặc custom |
| `playwright-core` | `chromiumoxide` / CDP |
| `systray` / `systray2` | `tray-icon` / `tao` |
| `open` | `open` crate |

## 2. Kiến trúc đích

Workspace `rust/`:

| Crate | Trách nhiệm |
|---|---|
| `router-server` | Axum + hyper + tokio + tower-http; HTTP/1.1 + HTTP/2, SSE streaming, backpressure |
| `router-core` | Model parsing, combo/account fallback, translator, RTK, usage, orchestration |
| `router-providers` | Provider registry + executor, config-driven, static dispatch, sinh từ spec/provider data |
| `router-db` | SQLite schema v9, WAL, migration legacy JSON |
| `router-auth` | API key, cookie/JWT, OAuth, token refresh, SAML/OIDC |
| `router-cli` | `clap`, tray, updater |
| `router-mitm` | `rustls` + CA (`rcgen`), cert/IP semantics |
| `router-ui` | Leptos/Dioxus thay Next/React (Phase 5) |
| `xtask` | Build, codegen, test, benchmark |

Nguyên tắc:

- Giữ contract bên ngoài: `/v1/*`, `/api/*`, env vars, `data.sqlite`, CLI args/exit code, SSE event order, JSON shape.
- Config language-neutral: sinh Rust/JSON/TOML từ config/provider registry hiện tại; không viết tay 157 file registry; không reflection runtime.
- Không dùng `napi-rs` trong hot path; bridge chỉ để record/diff/gate trong giai đoạn chuyển đổi.
- Hot path thuần Rust: `bytes::Bytes` zero-copy stream, `serde_json::value::RawValue`, `reqwest` connection pool, regex compile một lần (`LazyLock`/`OnceLock`), bounded channel, SQLite write batching.

## 3. Lộ trình

| Phase | Nội dung | Gate |
|---|---|---|
| 0. Baseline & harness | Chốt Node 22.23.4; từ repo root chạy `(cd tests && npx vitest run --reporter=json --outputFile=__baseline__/current.json) && node tests/__baseline__/verify-no-regression.mjs tests/__baseline__/current.json` (suite có known-fail, xem `tests/__baseline__/known-fails.txt`); đo TTFT/p50/p95/RSS/CPU/req/s; lưu obligations ledger; tạo `rust/RULES.md`, workspace skeleton, CI. | Baseline test rõ ràng; replay bản gốc 100%; metric baseline đã lưu. |
| 1. Core + config | Codegen provider/config/registry/model aliases; port translator schema, pure utilities, model parsing, RTK pure functions, SSE utils. | Từng unit: `bridge` → `record` → port → `diff`/`fuzz` → `bench` → `gate` → `enable`; `node tests/__baseline__/verify-providers.mjs`, `node tests/__baseline__/verify-alias.mjs`, `node tests/__baseline__/verify-oauth-urls.mjs` pass. |
| 2. Hot path `/v1/*` | `app_front_door .` tạo Axum front door fallback Node. Port toàn bộ 25 route `/v1` + `/v1beta` (gồm `/v1`, `chat/completions`, `messages*`, `responses*`, `models*`, `embeddings`, `audio/*`, `images/generations`, `videos/*`, `search`, `systemone`, `usage`, `web/fetch`, `api/chat`, `v1beta/models*`); translator, executor, combo/fallback, token refresh, usage, SSE transform. | `app_replay` pass 100%; `bench` speedup > 1 cho hot unit; shadow diff; fallback rate giảm dần; cutover theo route/provider. |
| 3. Management API + stateful | Port 195 route management: auth/JWT/SAML/OIDC, settings/backup, providers/connections/nodes, OAuth, keys/aliases/combos/pricing, usage, prompt-injection, proxy-pools, blocked-ips, token-saver, security-log, notifications, sync/cloud, tunnel, headroom, pxpipe, cli-tools. | HTTP replay pass; migration test từ DB v9 + legacy JSON; giữ JSON shape. |
| 4. CLI + MITM + tray + browser | Port `cli/` bằng clap; thay dynamic eval/computed import bằng command registry; tray/updater; MITM rustls; Playwright → `chromiumoxide`/CDP. | CLI replay 100%; `obligations_check` sạch; security review IP/XFF/cert/OAuth/secrets. |
| 5. Dashboard UI | Chọn một trong hai phương án ở mục 4. Nếu 100% Rust: rewrite 28 page / 116 file JS dashboard (53 shared component + 57 component-dir) bằng Leptos/Dioxus. | Visual/e2e parity; không còn React/Next runtime. |
| 6. Cutover & cleanup | Phương án B: `obligations_check .` sạch; `app_lift .` chuyển `rust/app` thành pure Rust, fallback = 0; xóa Node/Next; packaging Windows/macOS/Linux; benchmark cuối; cập nhật docs. Phương án A dừng ở Rust gateway + static UI. | Phương án B: `map` 100% Rust; `app_lift` thành công; không fallback; báo cáo benchmark + security review. Phương án A: Node server/Next runtime bị loại, React bundle tĩnh vẫn chạy trong browser. |

Ước lượng tương đối: Phase 0–1 vài ngày–1 tuần; Phase 2 nhiều tuần; Phase 3–5 nhiều tháng nếu 1–2 dev. Không cam kết deadline trước khi có baseline.

Lưu ý Phase 0: `tests/__baseline__/verify-no-regression.mjs` tách test id bằng `f.name.split("/app/")[1]`. Checkout gốc nằm dưới `/Users/.../app/...`; trên Windows (`I:/...`) hoặc đường dẫn không chứa `/app/`, id thành `undefined :: ...` và mọi test fail bị báo là regression. Phải chạy trong path có `/app/` hoặc normalize `testResults[].name` (strip repo prefix) trước khi gọi gate; đối chiếu định dạng id với `known-fails.txt`.

## 4. Quyết định dashboard

Hai lựa chọn, chốt rõ:

**A. Static/Next UI phục vụ bởi Rust server (khuyến nghị cho Phase 0–4, đúng D3/D4)**

- Axum phục vụ toàn bộ `/v1/*` và `/api/*`; UI nằm ngoài Rust app.
- UI ship dưới dạng static build/SPA do Axum serve (`ServeDir` + SPA fallback), hoặc tạm proxy UI route sang Next render server; API logic không chạy Node.
- Cần tách API routes khỏi Next, xử lý dynamic routes `[id]` (SPA/query/catch-all) và chuyển khỏi `output: "standalone"` nếu muốn static export.
- Runtime vẫn còn JS bundle của React trên browser → chưa phải "hoàn toàn Rust".

**B. Rewrite UI bằng Rust ở Phase 5 (bắt buộc nếu yêu cầu "hoàn toàn bằng Rust" là tuyệt đối)**

- Dùng Leptos hoặc Dioxus; thay React/Next hoàn toàn.
- Phải chấp nhận thay thế/thu gọn component không có tương đương Rust (Monaco, xyflow, dnd-kit, recharts, zustand).

Lazy alternative: chấp nhận React UI tĩnh + backend Rust, dừng ở Phase 4.

## 5. Quy trình MCP

1. Map & chọn việc: `mcp-rust_anything_repo analyze . --whole-app --detail complete`; `next <crate>`.
2. Ghi hành vi gốc: `app_record . --http --run "node custom-server.js --port 20126" ...`.
3. Scaffold & nối dần: `app_front_door .`, `bridge`, `go . --command ...`, `app_wire`.
4. Kiểm chứng: `diff`, `shadow`, `fuzz`, `bench` (speedup < 1 reject), `gate`, rồi `enable`.
5. Chốt: `obligations_check .`, `app_replay .` fallback = 0, `app_lift .`.
6. Ghi đính chính hành vi vào `rust/RULES.md` bằng `mcp-rust_anything_repo rules . --add "<rule>"`; đọc lại bằng `rules .`.

UI không gate bằng MCP; dùng browser e2e/visual diff riêng.

## 6. Rủi ro và quyết định cần chốt

| Vấn đề | Ảnh hưởng | Đề xuất |
|---|---|---|
| UI 100% Rust | Monaco, xyflow, dnd-kit, recharts, zustand không có crate tương đương | Chọn A cho backend-first; B nếu bắt buộc 100% Rust |
| Error body exact/status-only | `app_record` so sánh byte-for-byte có thể khóa wording | Giữ status/header/JSON shape; chỉ exact message khi client phụ thuộc |
| Browser providers | Playwright khó thay bằng Rust CDP, dễ vỡ | Port sau bằng `chromiumoxide`; chấp nhận headless Chromium |
| Config 157 registry file (156 provider definitions) | Port tay dễ sai/phình | Codegen Rust/JSON từ nguồn hiện tại + baseline snapshot |
| JS semantics | Sai khác UTF-16 offsets, regex, Date, Intl, number | `record`/`fuzz`/`shadow`; ghi `rust/RULES.md` |
| DB compatibility | Mất dữ liệu người dùng | Giữ schema v9, WAL, migration legacy JSON; test migration trước cutover |
| Security | Auth, cookie/JWT, OAuth, SSRF, XFF, MITM CA | Giữ logic `custom-server.js` và các secret env; security review từng phase |
| TLS impersonation (`wreq-js`) | `claudeTlsClient`, `grokTlsClient`, `opencodeTlsClient`, default executor, `grok-web` phụ thuộc JA3/JA4; `reqwest`/rustls sai fingerprint → 403 | Dùng Rust crate `wreq` (BoringSSL) cho transport impersonation; test fingerprint/provider, không fallback ngầm sang `reqwest` |
| SAML (`@node-saml/node-saml`) | Chữ ký XML/canonicalization/SAML edge cases; crate Rust ít phổ biến hơn Node | Spike `samael`/`xmlsec` trước Phase 3; test ACS/metadata; ghi rõ nếu phải tự implement |
| 180 JSX parse errors + 7 blocked unit | Coverage MCP thiếu UI; dynamic code/regex/string offsets không bridge được | UI test riêng; rewrite tường minh, không port mù |
| Performance kỳ vọng | Không có baseline thì không chứng minh | Đo trước/sau bằng `bench` + workload thực tế; reject nếu chậm |

## 7. Việc làm ngay

1. Chuyển sang Node 22.23.4; ghi baseline test + performance.
2. Chốt policy: UI 100% Rust hay static UI + Rust backend; error body exact hay status-only.
3. Chạy MCP:
   - `mcp-rust_anything_repo obligations . --detail complete` → lưu ledger.
   - Build trước (`npm run build`), dùng `DATA_DIR` trỏ thư mục tạm để không ghi vào DB thật, rồi `mcp-rust_anything_repo app_record . --http --port 20126 --ready "GET /api/health" --run "node custom-server.js --port 20126" ...` cho `/v1` streaming + management API trọng yếu.
   - `mcp-rust_anything_repo app_front_door .` dựng `rust/app` Axum front door fallback Node.
4. Bắt đầu Phase 1: codegen config/provider + port nhóm wave 0, gate từng unit trước khi bật.
