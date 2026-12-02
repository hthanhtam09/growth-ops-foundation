# growth-ops-foundation

Growth Ops cho Mosaci Studio, tách khỏi repo app. Tài liệu chính: [growth/README.md](growth/README.md).

- Chạy: `node --no-warnings growth/cli.mjs help` (Node ≥ 22.13, khuyến nghị 24).
- Test: `node --no-warnings --test 'growth/test/*.test.mjs'`.
- Health check, GSC, GA4, digest chạy độc lập với repo app.
- Bước agent sửa code/nội dung Mosaci (Phase 3+) cần `GROWTH_TARGET_REPO=/đường/dẫn/tới/checkout/mosaci`; agent làm trong git worktree riêng của repo đó, không đụng working copy.
- Agent definitions nằm ở `.claude/agents/`; khi chạy agent trên repo app, runner sẽ cần chúng có mặt ở repo đó (Phase 3).
