For `impeccable` commands: root = storefront, `IMPECCABLE_CONTEXT_DIR=apps/admin` = dashboard. Infer from user keywords; ask if unclear.

## Context pointers

- **Issues & triage labels:** read [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md) before filing, triaging, or labeling GitHub issues in `darjss/vit-store`.
- **Domain glossary & ADRs:** read [`docs/agents/domain.md`](docs/agents/domain.md), root `CONTEXT.md`, and relevant `docs/adr/` entries before exploring or naming domain concepts.
- **PostHog funnels, conversion & revenue attribution:** read [`docs/agents/posthog-funnels.md`](docs/agents/posthog-funnels.md) first.
- **Messenger bots, `/courier`, `OrderBridge`, local ops DuckDB (`vit-ops`), & deploys:** read [`apps/messenger/AGENTS.md`](apps/messenger/AGENTS.md).

## Production database

The prod database has 25 connections, shared by the live API's Hyperdrive (12), amerik-vitamin's Hyperdrive (5), and PlanetScale's own processes (3). On 11-16 they filled up and direct logins failed with `53300` (#379).

- Read prod as `agent_ro`: `AGENT_RO_USER`, `AGENT_RO_PASSWORD`, and `AGENT_RO_HOST` from `~/dev/vit-store/.env.prod`, port `6432` (PgBouncer). Read-only with a 30s statement timeout.
- One connection per script (`max: 1` in postgres.js or Bun `SQL`), closed on exit. Run one DB script at a time.
- Never connect as `PLANETSCALE_USER` (reserved for Hyperdrive).
- Writes go through the admin/bot API, or a one-off script the owner approves first.
- `created_at` columns are `timestamp without time zone` (UTC): convert with `(created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ulaanbaatar'`.

## `vit-playground`

Maintenance scripts, product JSON dumps, QA reports, and scratch notes live in the sibling repo [`darjss/vit-playground`](https://github.com/darjss/vit-playground) at `../vit-playground` (`~/dev/vit-playground`). Keep `vit-store` for app source, ADRs, `docs/problems/`, and `plans/`.

| Path in `vit-playground` | Use                                                                           |
| ------------------------ | ----------------------------------------------------------------------------- |
| `scripts/`               | Catalog ops, cache, slugs, revenue reports, `ops-sync.ts`, `vit-ops.ts`       |
| `api-scripts/`           | DB/product maintenance importing `@vit/api` from the sibling `vit-store` repo |
| `data/`                  | Product JSON, `seed.sql`, sample images                                       |
| `reports/`               | Dogfood output, production QA snapshots                                       |
| `scratch/`               | Temp notes and one-off drafts                                                 |
| `vit-stock-review/`      | Catalogue audits, stock sheets, generated creatives                           |

`apps/messenger/scripts/` stays in `vit-store` (wired into worker dev/deploy).

## Lint & check

All lint and typecheck work follows one bar.

**Hard rejects**

- `oxlint-disable` / `eslint-disable` (any form)
- New rule overrides in `oxlint.config.ts` to make CI green
- `as any`, chained `as unknown as`, or vacuous `// SAFETY:` comments
- Schemas or types that accept everything just to satisfy a rule

**Fix order**

1. **Design first** — parse at I/O boundaries (valibot or wire schemas); internal code takes parsed types, not `unknown`.
2. **Contracts** — `satisfies`, named metadata types; no `Record<string, unknown>` without an owner contract.
3. **Assertions last** — only when a real invariant remains after step 1, with a `// SAFETY:` comment naming the concrete invariant.
4. **Complexity & oxlint gotchas** — refactor functions with cyclomatic complexity `> 15` into helpers (a single-line `complexity` disable with a `ponytail:` comment is allowed only on named legacy UI hotspots). Avoid `...(cond ? { k: v } : {})` (`anti-slop/no-conditional-empty-object-spread`) and explicit anonymous object types that widen literals (`no-known-value-widening`).

**Verify before PASS**

```bash
bun run check       # oxfmt + oxlint + tools/check-escapes.ts + tools/check-docs.ts
bun run check-types
bun run doctor      # local Bun, Docker, disk, env/cf, and dev-port check
```

## Working norms

- Merging to `main` triggers `.github/workflows/deploy.yml`, which deploys changed apps (`server`, `admin`, `storev2` via Alchemy `CloudflareStateStore`, `messenger` via Wrangler) and runs `/health-check` / `/health` smoke checks.
- Use the `btca-local` skill when work depends on third-party library internals; cite local paths in summaries.
- After an issue branch is approved/fixed, push it, open a PR, watch Macroscope (unless told otherwise), merge when safe, and clean up worktrees.
- In isolated worktrees, reference `~/dev/vit-store/.env.prod` via `--env-file` rather than shell-sourcing `.env*`. Never commit secrets or `messenger-chat-history/`.
