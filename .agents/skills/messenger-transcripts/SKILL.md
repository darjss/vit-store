---
name: messenger-transcripts
description: Investigate production Messenger conversations, wrong or missing bot replies, failed turns, handoffs, payment mismatches, or Telegram admin bot runs using local ops.duckdb (vit-ops) and Worker DO transcripts.
---

# Messenger transcripts

Each Messenger conversation is a Durable Object (`Conversation`) in `apps/messenger`; Telegram admin chats are `Admin` DOs. Production transcripts are synced every 5 minutes into `~/dev/scratchpad/vit-store/ops.duckdb` alongside Zernio chats and Postgres orders. Customer text is private — keep any dumps under `~/dev/scratchpad/vit-store/` and outside git.

## Steps

1. **Query `ops.duckdb` first (instant, ~80ms):**
   - By phone: `vit-ops phone <8digits>`
   - By customer name or conversation id: `vit-ops thread <nameOrConvId>`
   - Today's pulse or unpaid transfer list: `vit-ops today` / `vit-ops unpaid [days]`
   - Ad-hoc cross-join: `vit-ops sql "<query>"` (`zernio_messages`, `do_threads`, `do_turns`, `do_payments`, `orders_snapshot`)
   - If the event happened in the last 5 minutes, run `vit-ops sync` first.

2. **Live DO fallback** (for un-synced Telegram admin runs, raw `inbox`/`outbox` rows, or full message dumps):
   `ADMIN_TOKEN` sits in `~/dev/vit-store/.env.prod`.
   - Customer thread (`zernio:<accountId>:<conversationId>`):
     ```bash
     ADMIN_TOKEN=$(rg -N '^ADMIN_TOKEN=' ~/dev/vit-store/.env.prod | cut -d= -f2-)
     curl -fsS -H "authorization: Bearer $ADMIN_TOKEN" \
       "https://messenger.amerikvitamin.mn/admin/conversations/$(printf %s "$THREAD" | jq -sRr @uri)/transcript"
     ```
   - Telegram admin chat (`TELEGRAM_ADMIN_CHAT_ID` in `.env.prod`): `GET /admin/telegram/<chatId>/transcript`.
   - Whole-day dump into `~/dev/scratchpad/vit-store/messenger-eval/transcripts/<date>/`:
     `bun --env-file=~/dev/vit-store/.env.prod apps/messenger/scripts/eval/pull-transcripts.ts [--since YYYY-MM-DD]`

3. **Trace every turn in scope.** Done when every turn you were asked about is traced from its `inbox` event through its `messages` (`tool-call` → `tool-result`) and `turns` outcome to its `outbox` send (or the exact failing/pausing step is named).

## Transcript schema

`turn_id` joins every table inside a DO transcript:

- `inbox`: inbound events (`status`: `pending | processing | applied | done | failed`, `attempts`, `turn_id`, `payload`). Postback/quick-reply taps run code paths without a model turn.
- `messages`: AI SDK messages by `turn_id` (`tool-call` with `toolName`/`input`, `tool-result` with `output`). Superseded turns keep only the user message.
- `turns`: validated outcome saved before sending (`reply`, `handoff`, `superseded`).
- `outbox`: idempotent sends keyed `<turnId>:<part>` (payments/taps use `<eventId>` or `pay_<paymentNumber>`).
- `meta`: `paused_until`, `pause_kind`, `ad_id`, `customer_name`.

An `inbox` row with a `turn_id` but no `messages` threw before completion — check Worker logs.

## Crash / 500 log fallback

Only needed when a turn threw before writing to DO SQLite or for `inbound_drop` / `OrderBridge` runtime errors.

- **Cloudflare Workers Observability:** query `vit-store-messenger` with `$metadata.type == "cf-worker"`; JSON `console.log` fields are pre-parsed on `event.source` (event types in `apps/messenger/src/log.ts`).
- **Axiom (`vit-logs`):**
  ```apl
  ['vit-logs']
  | where ['resource.cloudflare.script_name'] == 'vit-store-messenger'
  | extend b = parse_json(body)
  | where tostring(b.thread) == '<thread>'
  | project _time, severity_text, event = tostring(b.event), body
  ```
- **Payment workflow state:** `bunx wrangler workflows instances describe vit-store-messenger-payment-watch pay_<paymentNumber>`
