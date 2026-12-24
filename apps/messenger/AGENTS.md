# `apps/messenger`

Guidance for both bots (customer Facebook Messenger + Telegram admin bot), `OrderBridge`, `/courier`, live ops inspection, and deploys.

## Architecture & boundaries

- **Runtime (ADR 0012, plan 029):** Cloudflare Workers + Agents SDK Durable Objects (`Ingress`, `Conversation`, `Admin`, `OrderBridge`) + `PaymentWatch` Workflow. Customer Messenger runs through Chat SDK with `@zernio/chat-sdk-adapter`; Telegram admin runs through `POST /telegram/webhook` + `Admin` DO. `POST /khan-sms` takes the Khan credit SMS the admin's iPhone forwards (ADR 0013, secret `KHAN_SMS_SECRET`).
- **Admission (`src/admit.ts`):** owns the Zernio boundary before Chat SDK sees events (signature check, configured Facebook accounts, 3-minute stale filter). Verify Zernio payload shapes against its OpenAPI spec or Zernio MCP `docs_search` before editing.
- **Code-owned money & fixed copy:** taps, orders, and payments run as code paths (`src/conversation*.ts`, `src/bridge/drafts.ts`). The model never computes totals or creates orders directly. Customer-facing fixed text lives in `src/copy.ts` and is owner-approved — ask before rewording.
- **Idempotent sends:** every outbound send goes through `sendPart` with a deterministic `<turnId>:<part>` key backed by the `outbox` table.

- **Purchases for Meta ads (`src/purchases.ts`):** the 5-minute cron reports chat orders through Zernio's `POST /v1/events`, one hour after the order, once per order and once per buyer in 7 days. Website orders are never reported here. Only the total and the buyer's page-scoped id are sent. Off while `META_PURCHASES_SINCE` is empty. `GET /admin/ingress/purchases` (bearer `ADMIN_TOKEN`) lists sent, skipped and failed orders with the reason.

## Local ops DuckDB (`vit-ops`)

Use `vit-ops` first for live ops, customer chats, orders, payments, or LLM tool-call debugging instead of writing ad-hoc Zernio / Postgres / CF telemetry scripts. A 5-minute `systemd --user` timer (`vit-ops-sync.timer`) incrementally syncs Zernio chats, Messenger DO SQLite transcripts (`/admin/conversations` + `/transcript`), and Postgres `orders_snapshot` (30d) into `~/dev/scratchpad/vit-store/ops.duckdb`:

- `vit-ops today [YYYY-MM-DD]` — daily orders, payments, bot vs Mom chats, LLM turns
- `vit-ops unpaid [days]` — open unpaid transfer orders joined with chat receipt / Mom thanks signals
- `vit-ops phone <8digits>` / `vit-ops thread <convId|name>` — DB orders + Zernio messages + DO LLM tool calls
- `vit-ops sql "<query>"` — read-only DuckDB SQL (`zernio_conversations`, `zernio_messages`, `do_threads`, `do_turns`, `do_payments`, `orders_snapshot`)
- `vit-ops sync [--full] [--only=zernio|do|pg]` — trigger an immediate sync

## Deploys, evals & backfills

- **Deploy:** run `deploy-messenger` (`~/.local/bin/deploy-messenger`) to fast-forward `~/dev/vit-store` on `main`, run `wrangler deploy` with `~/.config/cf/` creds, and smoke-check `/health`.
- **Old-order paid backfill:** `bun --env-file=~/dev/vit-store/.env.prod ~/dev/vit-playground/scripts/backfill-paid-orders.ts [--days=10]` runs a read-only dry-run off `ops.duckdb`; pass `--apply` only after owner review (note: `confirmTransferPayment` fires admin Telegram notifications).
- **Local stubs & eval harness:** `scripts/capture.ts` stands in for Zernio, `scripts/store-stub.ts` stands in for order/payment writes (never point local runs at prod mutations), `scripts/send-event.ts` sends signed events. Eval data lives outside git in `~/dev/scratchpad/vit-store/messenger-eval/` (`MESSENGER_EVAL_DIR`). Fresh eval cases: `bun --env-file=~/dev/vit-store/.env.prod scripts/eval/pull-zernio.ts` (run in background; ~10m), then `bun scripts/eval/build-cases.ts`, then `bun scripts/eval/run.ts --cases <EVAL_DIR>/cases-zernio-<date>.jsonl`.
- **Transcripts & deep debugging:** load the `messenger-transcripts` skill.

## Gotchas

- `ADMIN_TOKEN` for `messenger.amerikvitamin.mn/admin/*` lives in `~/dev/vit-store/.env.prod`.
- Cloudflare Workers Observability stores JSON `console.log` lines under `$metadata.type == "cf-worker"` with parsed fields on `event.source` (not `$metadata.message`).
- Pass `-dark-mode` with `stdin: "ignore"` (and `SET enable_progress_bar=false;` for box tables) when invoking `duckdb` non-interactively to avoid its 5s terminal background probe.
