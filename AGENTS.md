For `impeccable` commands: root = storefront, `IMPECCABLE_CONTEXT_DIR=apps/admin` = dashboard. Infer from user keywords. Ask if unclear.

## Agent skills

### Issue tracker

Issues and PRDs are tracked in GitHub Issues for `darjss/vit-store`; external PRs are not a triage surface. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the default five-label vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: root `CONTEXT.md` plus root `docs/adr/`. See `docs/agents/domain.md`.

### PostHog funnels

Funnel, conversion, revenue and attribution questions: read `docs/agents/posthog-funnels.md` first. It has the event spine, the Executor query path and the known data gaps.

### Production database

The prod database has 25 connections, shared by the live API's Hyperdrive (12), amerik-vitamin's Hyperdrive (5) and PlanetScale's own processes (3). On 11-16 they filled up, and every direct login failed with 53300 (#379).

- Agents and scripts read prod as `agent_ro`: `AGENT_RO_USER`, `AGENT_RO_PASSWORD` and `AGENT_RO_HOST` from the main checkout's `.env.prod`, on port 6432 (PgBouncer). The role is read-only with a 30 s statement timeout.
- One connection per script (`max: 1` in postgres.js or Bun SQL), closed when it ends. One script at a time.
- Never connect as `PLANETSCALE_USER`. That role feeds both Hyperdrives, and PlanetScale doesn't let us cap `agent_ro`, so this rule is the cap.
- Writes go through the admin API, or a one-off script the owner approves first.

### vit-playground

Maintenance scripts, product JSON dumps, QA/dogfood reports, and scratch notes live in the sibling repo [`darjss/vit-playground`](https://github.com/darjss/vit-playground) at `../vit-playground` (or `~/dev/vit-playground`). Keep `vit-store` for app source, ADRs, `docs/problems/`, and `plans/`.

| Path in vit-playground | Use                                                                            |
| ---------------------- | ------------------------------------------------------------------------------ |
| `scripts/`             | Catalog ops, cache maintenance, slugs, revenue reports, messenger explore      |
| `api-scripts/`         | DB/product maintenance; imports `@vit/api` from the sibling vit-store checkout |
| `data/`                | Product JSON, `seed.sql`, sample images                                        |
| `reports/`             | Dogfood output, production QA snapshots                                        |
| `scratch/`             | Temp notes and one-off drafts                                                  |
| `vit-stock-review/`    | Catalogue audits, stock sheets, generated creatives                            |

`apps/messenger/scripts/` stays in vit-store (wired into worker dev/deploy). Do not move those back into vit-store root `scripts/`. Run playground scripts from `vit-playground` or via `bun ../vit-playground/scripts/...` from vit-store; see vit-playground `README.md`.

## Lint & check

All lint and typecheck cleanup (anti-slop, nkzw, CI gates) follows the same bar. The rules below apply to **every** lint phase.

**Hard rejects**

- `oxlint-disable` / `eslint-disable` (any form)
- New rule overrides in `oxlint.config.ts` to make CI green
- `as any`, chained `as unknown as`, or vacuous `// SAFETY:` comments
- Schemas or types that accept everything just to satisfy a rule

**Fix order**

1. **Design first** — parse at I/O boundaries (valibot or existing wire schemas), name domain types, fix data flow. Internal code takes parsed types, not `unknown`.
2. **Contracts** — `satisfies`, named metadata types; no `Record<string, unknown>` without an owner contract.
3. **Assertions last** — only when a real invariant remains after step 1. The `// SAFETY:` comment must state the **concrete invariant** that proves the assertion (e.g. "parsed by `fooSchema` on the prior line", "Drizzle row from `orders` table").
4. **Complexity / framework rules** — refactor first. A single-line `complexity` disable with a `ponytail:` comment is allowed only on legacy UI hotspots named in the plan; never blanket-off a rule category.

**Verify before PASS**

```bash
bunx vp lint <path>
bunx vp fmt --check
```

Do not merge a lint PR whose only diff is config overrides or comment spam.

- Use caveman-style output for worker/reviewer agents: terse chat only, details in summary/report files.
- Use the `btca-local` skill whenever work depends on third-party/local repo internals, especially Flue. Inspect source/examples before assuming APIs. Cite local paths in summaries when decisions depend on those internals.
- Use the `karpathy-guidelines` skill when writing, reviewing, or refactoring code: surgical changes, simple direct design, explicit assumptions, and verifiable success criteria.
- For reviews, use `thermo-nuclear-code-quality-review` only. Do one review pass; if the author fixes first-pass findings and checks/proof are green, push/PR/merge without a second review unless risk is high or the maintainer asks.
- After an issue branch is approved/fixed, proactively push it, open a PR, watch Macroscope only unless told otherwise, merge when safe, clean up worktrees, then start the next unblocked `ready-for-agent` issue.
- In isolated worktrees, copy or reference local `.env*` only when needed for testing and safe. Never commit secrets/private exports. Do not shell-source `.env` blindly; it may be malformed for shell.
- Keep `messenger-chat-history/` private and untracked. Do not commit it or derived private payloads.

## Messenger agent implementation notes

- Both bots are `apps/messenger` (ADR 0012, plan 029): Agents SDK Durable Objects, Chat SDK with `@zernio/chat-sdk-adapter` for customer Messenger, a plain `POST /telegram/webhook` handler plus the `Admin` DO for the Telegram admin bot. `apps/agent` and `packages/assistant` are gone.
- `src/admit.ts` owns the Zernio boundary before Chat SDK sees anything: signature check, incoming Facebook DMs for configured accounts, three-minute stale filter. Check Zernio shapes against its OpenAPI spec or the Zernio MCP `docs_search` tool before changing them.
- Taps, orders and payments are code paths in `src/conversation.ts`. The model never creates orders or writes totals. Customer-facing fixed text lives in `src/copy.ts` and is owner-approved; do not reword it without asking.
- Every send goes through `send()` with a deterministic `<turnId>:<part>` idempotency key and the `outbox` table.
- Local runs: `scripts/capture.ts` stands in for Zernio, `scripts/store-stub.ts` stands in for order and payment writes (never point local runs at production mutations), `scripts/send-event.ts` sends signed events. `scripts/eval/` is the eval harness (TypeScript, runs against the local `wrangler dev` stack). All eval data lives outside every checkout in `~/dev/scratchpad/vit-store/messenger-eval/` (override with `MESSENGER_EVAL_DIR`): Zernio dumps, photos, cases and results. Fresh cases from real traffic: `bun --env-file=<main checkout>/.env.prod scripts/eval/pull-zernio.ts` (defaults to the main page, since yesterday 00:00 UB), then `bun scripts/eval/build-cases.ts`, then `bun scripts/eval/run.ts --cases <EVAL_DIR>/cases-zernio-<date>.jsonl`. The pull is slow (about 10 min for 160 conversations), so run it in the background. Production transcripts with tool calls: the `messenger-transcripts` skill.

### Local ops DuckDB & fast gotchas

- **Use `vit-ops` first for any live ops, chat, order, payment, or LLM tool-call lookup** instead of writing ad-hoc Zernio / Postgres / CF telemetry scripts. A 5-minute `systemd --user` timer (`vit-ops-sync.timer`) incrementally syncs Zernio chats, Messenger DO SQLite transcripts (`/admin/conversations` + `/transcript`), and Postgres `orders_snapshot` (30d) into `~/dev/scratchpad/vit-store/ops.duckdb`:
  - `vit-ops today [YYYY-MM-DD]` — daily orders, payments, bot vs Mom chats, LLM turns
  - `vit-ops unpaid [days]` — open unpaid transfer orders joined with chat receipt / Mom thanks signals
  - `vit-ops phone <8digits>` / `vit-ops thread <convId|name>` — full DB + Zernio + DO tool-call timeline
  - `vit-ops sql "<query>"` — read-only DuckDB SQL (`zernio_conversations`, `zernio_messages`, `do_threads`, `do_turns`, `do_payments`, `orders_snapshot`)
  - `vit-ops sync [--full]` — trigger an immediate incremental (or full) sync
- **Messenger deploy:** run `deploy-messenger` (`~/.local/bin/deploy-messenger`) to fast-forward `~/dev/vit-store` on `main`, run `wrangler deploy` with `~/.config/cf/` creds, and smoke-check `/health`.
- **Old-order payment backfill:** `bun --env-file=~/dev/vit-store/.env.prod ~/dev/vit-playground/scripts/backfill-paid-orders.ts [--days=10]` runs a read-only dry-run off `ops.duckdb`; pass `--apply` only after owner review.
- **Gotchas that cause wasted retries:**
  - Postgres `created_at` is `timestamp without time zone` (stored in UTC): convert with `(created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ulaanbaatar'`.
  - `oxlint` rejects `...(cond ? { k: v } : {})` (`anti-slop/no-conditional-empty-object-spread`), explicit anonymous object types that widen literals (`no-known-value-widening`), and functions with cyclomatic complexity `> 15`.
  - Cloudflare Workers Observability stores JSON `console.log` lines under `$metadata.type == "cf-worker"` with parsed fields on `event.source` (not `$metadata.message`).
  - `ADMIN_TOKEN` (for `messenger.amerikvitamin.mn/admin/*`) lives in `~/dev/vit-store/.env.prod`.
  - Pass `-dark-mode` with `stdin: "ignore"` when invoking `duckdb` non-interactively to avoid its 5s terminal background probe.
