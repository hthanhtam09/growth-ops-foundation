# Growth Ops — Mosaci Studio

Hệ thống agent vận hành tăng trưởng: nghiên cứu → chọn ưu tiên → tạo nội dung/asset → implement → QA → phát hành trong phạm vi được phép → đo → điều chỉnh. Giai đoạn hiện tại: **Phase 1 (foundation) xong; bootstrap mode** — chỉ L0 (đọc) và L1 (nháp/local) được phép, mọi thao tác trả phí tắt cho tới khi owner chốt ngân sách.

Yêu cầu: Node ≥ 22.13 (khuyến nghị 24, như CI). Không thêm dependency nào vào `package.json`.

## 1. Kiến trúc thực tế

| Lớp | Ở đâu | Ghi chú |
|---|---|---|
| Agent definitions | `.claude/agents/growth-*.md` (7 agent) | Claude Code subagent; chạy headless bằng `claude -p --agent growth-…` |
| Instruction / rules | `growth/instructions/GROWTH.md`, `growth/rules/*.md` | Thứ tự ưu tiên ghi ở đầu `GROWTH.md` |
| Orchestrator + state machine | `growth/src/tasks.mjs`, `runner.mjs` | 11 trạng thái, guard, dedupe, lock, checkpoint, retry, loop guard |
| Tool/connectors | `growth/src/connectors/google.mjs`, `jobs/*.mjs` | GSC + GA4 read-only (service account), health check HTTP, Bing: chờ Phase 2 |
| Storage bền vững | `growth/.data/growth.db` (SQLite, `node:sqlite`) | gitignored; không chứa credential, không dữ liệu khách hàng thô |
| Scheduler/runner | `growth/src/scheduler.mjs` + timer ngoài (`growth/deploy/`) | `tick` chạy job đến hạn, không chạy chồng |
| Approval boundary | `growth/config/policy.json` + `src/policy.mjs`, `approvals.mjs` | Policy được enforce trong code, thắng mọi văn bản |
| Budget | `growth/config/budget.json` + `src/budget.mjs` | Hard stop khi chưa owner chốt; circuit breaker |
| Reporting / observability | `runs`, `actions`, `evidence` tables; digest `growth/.data/reports/` | Mọi log qua `redact()` |
| Adapter cho admin sau này | Gọi thẳng `src/*.mjs` (`listTasks`, `listApprovals`, `decideApproval` với actor `owner:<id>`) | Không cần viết lại core |

Đội agent: `growth-lead` (điều phối), `growth-analyst` (GSC/Bing/GA4), `growth-editor` (nội dung/SEO), `growth-visual` (demo/asset), `growth-engineer` (landing/onboarding/tracking), `growth-distribution` (nháp phân phối), `growth-qa` (QA độc lập, không có quyền sửa file). Mỗi task chỉ giao một agent; QA bắt buộc khác agent tác giả (enforce).

## 2. Runbook

Tất cả lệnh chạy từ gốc repo: `node growth/cli.mjs <lệnh>` (`help` để xem đủ).

| Việc | Lệnh |
|---|---|
| Xem tổng quan | `status` |
| Chạy một vòng (job đến hạn) | `tick` — thêm `--dry-run` để agent dùng fixture, không tốn phí |
| Chạy một job ngay | `tick --only=health_check` (hoặc `sync_gsc`, `sync_ga4`, `digest`, `prune`) |
| Xem task | `tasks [--state=blocked]`, `task <ID>` (kèm lịch sử, evidence, approval) |
| Tạo task | `propose file.json` (dedupe + cooldown 7 ngày) |
| Xem evidence | `task <ID>`; file chi tiết ở `growth/.data/evidence/` |
| Duyệt / từ chối | `approvals`, `approve <AID> [--note=..]`, `reject <AID>` |
| Resume task blocked | `resume <ID>` |
| Dừng toàn bộ | `stop --reason=..` hoặc `touch growth/.data/STOP` (không cần CLI) |
| Bật lại | `start` |
| Chi phí | `cost` |
| Digest | `digest --print` (ghi `reports/digest-YYYY-MM-DD.md` + `latest.html`) |
| Ghi quyết định owner | `decide <key> --value=.. --ref=<link/ngày xác nhận>` |
| Dọn log | `prune --days=90` |

Lệnh owner (`approve`, `reject`, `resume`, `start`, `decide`, `resolve`, `move … approved/released/closed`) cần terminal tương tác và **tự từ chối khi chạy bên trong một agent run** (biến `GROWTH_TASK_ID`). Cờ `--i-am-owner` cho phép chạy từ script của chính owner; agent run vẫn bị chặn.

## 3. Bảng quyền theo action

| Mức | Action (policy.json) | Bootstrap hiện tại |
|---|---|---|
| L0 | `http.get.public`, `gsc.read`, `bing.read`, `ga4.read`, `ads.read`, `repo.read`, `memory.write`, `report.write`, `ai.call`* | Cho phép (*`ai.call` còn cần ngân sách) |
| L1 | `fs.write.worktree` (chỉ trong `write_paths` của agent, trừ protected paths), `draft.create`, `test.run`, `build.run`, `media.generate`* | Cho phép trong worktree riêng |
| L2 | `git.commit`, `git.push`, `site.publish`, `indexnow.submit`, `bing.submit_url`, `gsc.request_indexing`, `social.post` | **Tắt**. Sau pilot: owner đặt `mode: "bounded"` + liệt kê từng action trong `l2_allow`; mỗi lần vẫn cần QA pass + approval gắn hash artifact |
| L3 | Ads (create/enable/pause/budget/bid/targeting/auto-apply), payment method, mua dịch vụ, billing/pricing, cấp quyền/bảo mật, outreach | Luôn cần approval cụ thể; **không bao giờ** chạy từ scheduler; approval tài chính phải đủ account/campaign/action/cũ→mới/currency/limit/thời gian/rủi ro/rollback |

Protected paths (mọi agent chỉ đọc): `lib/errors/client.ts`, `lib/billing/**`, credits/plans/downloadCharge, `lib/access/**`, API billing/webhooks/credits/download, thuật toán chuyển ảnh (`lib/colorByNumber`, `lib/trace`, `lib/facetHatch`, quantize/pixelate/palette), `supabase/**`, `.env*`, `wrangler.jsonc`, `.github/**`, policy/budget. Sau mỗi agent run, runner diff worktree và block task nếu agent ghi ra ngoài phạm vi.

## 4. Memory và schema

Bảng chính trong `growth.db`: `tasks`, `task_events`, `runs`, `actions`, `evidence`, `approvals`, `budget_ledger`, `facts` (product / decision / ops), `content_inventory`, `asset_inventory`, `experiments`, `metrics`, `sync_state`, `locks`. Schema: `growth/src/db.mjs`.

- Mỗi fact có source, thời điểm, scope, VERIFIED/INDICATION/NOT VERIFIED. Freshness: product 30 ngày, ops 1 ngày, GSC 4, GA4 2, content 14, asset 90; decision không hết hạn mà bị thay thế.
- Owner decision chỉ ghi được bởi owner và phải có tham chiếu xác nhận; suy luận của agent không thể thành decision (enforce).
- Giá trị mâu thuẫn được lưu `conflict`, không ghi đè; owner xử lý bằng `resolve`.
- Retention mặc định 90 ngày (`prune`), giữ lại log của task còn mở và approval còn hiệu lực.

## 5. Scheduler

`tick` là một lần chạy ngắn; cần một timer ngoài gọi nó. Lịch nằm ở `growth/config/schedule.json` (giờ Việt Nam): health 09:00, GSC 09:15, GA4 09:20 hằng ngày; digest thứ Hai 09:30; prune Chủ nhật. `agent_work` (trả phí) và Bing đang `enabled: false`.

Ba lựa chọn hạ tầng (owner chọn, chưa cài cái nào):

| Nơi chạy | Ưu | Giới hạn thực tế |
|---|---|---|
| Mac của owner — `growth/deploy/com.mosaci.growth.tick.plist` (launchd, 15 phút/lần) | Đơn giản, state ở local, mạng tới site OK | Chỉ chạy khi máy thức và đã đăng nhập; máy ngủ thì bù ở tick sau; không phải 24/7 |
| GitHub Actions — `growth/deploy/github-actions-growth.yml.template` | Chạy khi máy tắt | State qua cache (có thể mất); tốn phút Actions repo private; cần secret service account |
| VM/worker nhỏ | 24/7 thật | Thêm chi phí và việc vận hành |

Hệ thống **chưa** được gọi là tự vận hành: chưa có job nào chạy theo lịch khi không có phiên chat.

## 6. Kết nối

| Nguồn | Trạng thái | Cần gì |
|---|---|---|
| Website public (health check) | Đã kiểm 2026-12-02 bằng browser trên máy owner: 12 trang chính 200, canonical đúng, không noindex, có trong sitemap (371 URL) → NO CHANGE. Máy cloud bị chặn mạng tới domain nên dữ liệu được replay qua job (`growth/tools/replay-capture.mjs`). | Runner chạy trên máy owner/CI để kiểm trực tiếp |
| GSC | Code xong, test bằng fixture. **Chưa kết nối thật.** | Service account read-only + Restricted user trên property |
| GA4 | Code xong, có chặn nhầm property dev (so measurement ID với `.env.production`). **Chưa kết nối thật.** | Service account Viewer + property id |
| Bing | Chưa implement (Phase 2) | API key read-only |
| Google Ads | Không kết nối | Chỉ khi owner muốn, read-only |

## 7. Kiểm thử

`node --no-warnings --test 'growth/test/*.test.mjs'` — 34 test, exit 0 (mock/fixture, không mạng). Bao gồm: không chạy trùng, restart resume từ checkpoint, ghi ngoài scope bị chặn, thiếu credential → blocked một lần, session hết hạn → handoff không retry, rate limit → backoff theo Retry-After, hết budget → dừng, timeout → checkpoint + retry có giới hạn, L2 cần approval, approval hết hạn/artifact đổi → mất hiệu lực, tài chính không qua đường tự động, log redact, không release fixture, read-only không ghi ngoài, scheduler không chồng, kill switch dừng job đang chạy an toàn, loop guard, NO CHANGE, memory decision/conflict, GSC idempotent, GA4 dev/prod guard. Mock pass không thay cho kiểm connector thật.
