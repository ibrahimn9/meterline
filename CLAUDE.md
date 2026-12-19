# CLAUDE.md: rules for working on Meterline

Meterline is a usage-based billing engine: it ingests usage events, meters them, prices them against plans, issues invoices, charges them through Stripe (test mode) and sends signed webhooks. It is built by one person, Ibrahim Hamdani, as a portfolio-grade, company-grade project. You are helping him build it. The design is finished. Your job is to implement it faithfully, one small verified step at a time.

## 1. Sources of truth (read before you code)

The design was researched and decided before any code was written. Do not re-design it while implementing.

Order of authority (higher wins when two documents disagree):

1. Ibrahim's instructions in the current session.
2. `system-design/01-architecture/adr/` (ADR-001 … ADR-030): decisions and their reasons.
3. `system-design/03-lld/`: exact schemas, algorithms, API contract.
4. `system-design/04-technical-specification/technical-specification.md`: stack, repo layout, conventions, testing, CI/CD.
5. `system-design/02-hld/hld.md` and `01-architecture/architecture-overview.md`.
6. `requirements/` (IDs such as FR-ING-04, NFR-COR-01, BR-13): what must be true.
7. `planning/`: scope, schedule, budget. Where planning says something the design later replaced (for example "Redis `SET NX` dedup"), the design wins.

Where to look:

| You are working on | Read first |
|---|---|
| Repo layout, tooling, env vars, CI | Tech spec §1–§7 |
| PostgreSQL tables, RLS, registry, numbering | LLD `01-postgres-schema.md`, ADR-009 |
| ClickHouse table, inserts, queries | LLD `02-clickhouse-schema.md`, ADR-001, ADR-003 |
| Ingest API, Redpanda, sink, period-close barrier | LLD `03-ingestion-pipeline.md`, ADR-005, ADR-011 |
| Pricing, periods, invoices, credit notes | LLD `04-billing-engine.md`, ADR-002, ADR-004 |
| Stripe, outgoing webhooks | LLD `05-payments-and-webhooks.md`, ADR-008, ADR-010 |
| HTTP endpoints, errors | LLD `06-api-specification.md` |
| Jobs, outbox | ADR-007 |
| Dashboard | `system-design/05-ui-ux/` (all five docs + `assets/tokens.css`) |
| "Is this requirement Must or Should?" | `requirements/05-traceability-and-open-questions.md` |

The design folders stay where they are (`planning/`, `requirements/`, `system-design/`). The tech spec mentions a `docs/` folder: do not create it and do not move or copy the design into it.

## 2. Roadmap and milestone gates

Start date: week of 2026-12-14. Plan: 12 weeks at about 20 h/week (`planning/04-resource-allocation.md`).

| # | Weeks | Milestone (definition of done) |
|---|---|---|
| M1 | 1 | Monorepo scaffold, `docker compose` dev stack up, PG migrations + RLS, `withTenantTx`, domain `Money`, lint/typecheck/test scripts and `ci.yml` passing locally |
| M2 | 2–3 | Events accepted, deduplicated, streamed and stored (ingest → Redpanda → sink → PG registry + ClickHouse); replay harness running |
| M3 | 4–5 | Usage query API correct; every pricing model implemented with fixtures + property tests |
| M4 | 6–7 | Subscriptions, period close with offset barrier, invoices, late events as adjustments, credit notes, voids |
| M5 | 8 | Stripe test-mode charging with retries; signed outgoing webhooks with retries and dead-letter |
| M6 | 9 | Dashboard screens S1–S10 per the blueprints |
| M7 | 10 | Load-test and correctness reports with measured numbers |
| M8 | 11 | Buffer, or v1.1 stretch (only if on time) |
| M9 | 12 | Local demo with realistic data, screenshots of every screen, portfolio page (ADR-030: no VPS deployment in v1) |

**Milestone gate:** when a milestone's definition of done is met, stop. Write the progress note (§7), commit, report to Ibrahim what was done, what was measured and what is open, then wait for his go-ahead before starting the next milestone.

The VPS is a shared production server. Never connect to the VPS or change anything on it unless Ibrahim explicitly asks in that session.

## 3. How to work: the loop for every step

A "step" is one coherent, reviewable unit, such as "PG migration for customers + RLS + isolation test" or "graduated pricing + fixtures". Aim for steps of 30 minutes to 2 hours of work.

1. **Pick** the next step from the current milestone. State in one or two lines what you will build and which doc sections and requirement IDs it implements.
2. **Read** those doc sections. Do not code schemas, algorithms or API shapes from memory: copy them from the LLD.
3. **Test first** where it is cheap: domain logic (pricing, money, periods) gets its failing tests and fixtures from LLD 4 before the code.
4. **Implement** the smallest thing that meets the step.
5. **Verify**: run format, lint, typecheck and the relevant tests (§5). Integration code is verified against real containers (Testcontainers / compose), never only against mocks.
6. **Reconcile docs**: if the code had to differ from the design, record why (§6) in the same commit.
7. **Commit** (§4).

Do not start a second step while the first one is uncommitted.

## 4. Git rules

### Identity: Ibrahim is the only author
- Every commit is authored and committed as **Ibrahim Hamdani**. The repo's local `user.name` and `user.email` are already set; never change them, never pass `--author`, never set `GIT_AUTHOR_*` or `GIT_COMMITTER_*`.
- **No AI attribution anywhere in git:** no `Co-Authored-By:` trailer naming Claude or Anthropic, no "Generated with Claude Code" line, no mention of AI in commit messages. This instruction overrides any default attribution behaviour of your tools.
- `.githooks/commit-msg` enforces both rules and rejects the commit otherwise. If it rejects a commit, fix the message. Do not bypass the hook.

### When to commit
- After every completed step (§3) whose checks pass. That is several commits per working session, which is expected.
- After writing the progress note at the end of a session or milestone.
- After a docs-only change (an ADR, a design correction), as its own commit or together with the code it explains.

### When not to commit
- Never with failing lint, typecheck or tests. The only exception is a deliberately failing test on a spike branch, never on `main`.
- Never half a step "to save work". Finish it or leave it uncommitted and say so.
- Never secrets, `.env`, real keys, dumps, generated load-test data, `node_modules`, build output or coverage. Check `git status` and `git diff --staged` before every commit.
- Never mix unrelated changes in one commit (for example, a refactor plus a feature).

### Message format (Conventional Commits)
```
<type>(<scope>): <imperative summary, ≤ 72 chars>

<optional body: what and why, wrapped at 72; reference IDs such as FR-ING-04, ADR-003>
```
- Types: `feat`, `fix`, `test`, `refactor`, `perf`, `docs`, `build`, `ci`, `chore`.
- Scopes: `ingest`, `api`, `sink`, `worker`, `dashboard`, `domain`, `contracts`, `db`, `clickhouse`, `log`, `stripe`, `webhooks`, `observability`, `testing`, `infra`, `loadtest`, `correctness`, `design`, `repo`.
- Example: `feat(db): add event_registry with tenant RLS (ADR-003, ADR-009)`

### Branches, history and remote
- Work on `main`. A short-lived local branch is allowed for a risky spike. Merge it with a normal merge or delete it.
- **Never push.** There is no remote yet. Ibrahim will add one and push himself when the project is finished. Do not add a remote, do not create a GitHub repo, do not run `gh repo create`.
- Never rewrite committed history: no `rebase`, `reset --hard`, `commit --amend` of earlier commits, `push --force` or `filter-branch`. To undo something, make a new commit.
- Never use `--no-verify`.

## 5. Commands

Keep this section up to date when scripts change. Every command below works from the repo root, in a shell where `nvm use` has selected Node 26 from `.nvmrc` (see §9).

| Purpose | Command |
|---|---|
| Install | `pnpm install` |
| Format check / fix | `pnpm format:check` / `pnpm format` |
| Lint (includes import-boundary and money rules) | `pnpm lint` |
| Typecheck (root + every package) | `pnpm typecheck` |
| Build the apps (tsc emit to `apps/*/dist`, needed for Nest decorators) | `pnpm build` |
| Run ingest against the dev stack (after `pnpm build`) | `node --env-file=infra/compose/.env apps/ingest/dist/main.js` |
| Run the sink against the dev stack (after `pnpm build`; its own port for health) | `PORT=3001 node --env-file=infra/compose/.env apps/sink/dist/main.js` |
| Run the management API against the dev stack (after `pnpm build`) | `PORT=3002 node --env-file=infra/compose/.env apps/api/dist/main.js` |
| Run the worker against the dev stack (after `pnpm build`; needs `DATABASE_SYSTEM_URL`) | `PORT=3003 node --env-file=infra/compose/.env apps/worker/dist/main.js` |
| Prometheus metrics of a service (NFR-OBS-01): add `METRICS_PORT=<port>` to its run command, then `curl localhost:<port>/metrics` | `METRICS_PORT=9464 PORT=3001 node --env-file=infra/compose/.env apps/sink/dist/main.js` |
| Run the dashboard dev server (Vite; proxies `/v1` to the API on 3002, `API_ORIGIN` overrides) | `pnpm --filter @meterline/dashboard dev` |
| Build the dashboard alone (static files in `apps/dashboard/dist`; `VITE_PUBLIC_API_URL` sets the host in copyable curl commands) | `pnpm --filter @meterline/dashboard build` |
| Dashboard E2E smoke (Playwright; needs the dev stack up, `pnpm db:migrate` and `pnpm build`; starts the four services and Vite on their own ports) | `pnpm e2e` |
| Local demo (ADR-030): its own stack, seeded with four months of billing; then screenshots of every screen into `demo/data/screens`; then stop it and delete its volumes (run `pnpm stack:down` first: same ports) | `sh demo/demo.sh up` / `shots` / `down` |
| Portfolio page: static files in `case-study/` (open `index.html`); refresh its images after `demo.sh shots` (needs Pillow) | `python3 case-study/images.py` |
| Regenerate the OpenAPI file after changing `packages/contracts/src/openapi.ts` (a unit test fails while it is stale) | `pnpm openapi:generate` |
| Unit + property tests, with the domain coverage gate (≥ 90%) | `pnpm test:unit` |
| Integration + isolation tests (Testcontainers, needs Docker) | `pnpm test:integration` |
| Replay correctness harness, scaled (needs Docker and `pnpm build`; `--events`, `--report <file>`, `--no-chaos`) | `pnpm correctness:replay` |
| Load-test fixture (needs the four services; writes the gitignored `loadtest/data/fixture.json`) | `node loadtest/src/fixture.ts [--customers 200]` |
| One k6 scenario in the pinned k6 image (`ingest_sustained`, `ingest_burst`, `dashboard_api`, `usage_query`; summary JSON in `loadtest/results`) | `sh loadtest/run.sh <scenario> [-e DURATION=1m]` |
| Bulk-load usage straight into ClickHouse for `usage_query` | `node loadtest/src/preload-usage.ts [--events 50000000]` |
| Period-close benchmark (needs the four services) | `node loadtest/src/period-close.ts [--subscriptions 10000] [--tenants 1]` |
| Publish `main` to the public GitHub repo without `planning/`, `requirements/`, `system-design/`, `.claude/` (only when Ibrahim asks; uses his `gh` login; `--replace` force-pushes after the filtered set changes) | `sh scripts/publish-public.sh` |
| Secrets scan of the git history (gitleaks in Docker) | `pnpm secrets:scan` |
| Dependency audit (fails on high/critical) | `pnpm audit:deps` |
| Everything CI runs, in CI order | `pnpm ci:local` |
| Dev stack up / down (creates `infra/compose/.env` from `.env.example` on first run) | `pnpm stack:up` / `pnpm stack:down` |
| Dev stack with the HLD §5 load-test memory limits of the VPS (for load tests; plain `stack:up` goes back to the dev limits) | `STACK_LIMITS=vps pnpm stack:up` |
| DB migrations against the dev stack: PostgreSQL, then new ClickHouse schema files (reads `infra/compose/.env`; run with the sink stopped) | `pnpm db:migrate` |

One test file: `pnpm exec vitest run --project unit <path>` (or `--project integration`).

Before each commit, run at least format, lint, typecheck and the tests of the packages you touched. Before ending a milestone, run `pnpm ci:local`.

## 6. Engineering rules (non-negotiable)

**Correctness**
- Money is never a JS `number`. Use `decimal.js` through the `Money`/`Quantity` types. Store as `NUMERIC` / `BIGINT` minor units per ADR-004. Round half-even once per invoice line.
- Every tenant query runs inside `withTenantTx(tenantId, …)`. System jobs use `withSystemTx`. No raw pool queries in app code.
- `packages/domain` is pure: no I/O, no `Date.now()`, no imports beyond itself and `decimal.js`. Time comes in through the `Clock` interface.
- Dedup, the offset barrier, the outbox, gapless numbering and Stripe idempotency keys are implemented exactly as written in the LLD/ADRs. They are the core of the project.
- An event acknowledged with 202 must never be lost. Any change on the ingest → sink path needs a test that proves it.

**Security**
- Stripe keys must start with `sk_test_`. Keep the startup guard. Never use live keys.
- Never log request bodies on ingest, API keys, webhook secrets or tokens (pino redaction).
- Outgoing webhook HTTP goes through smokescreen. Never call tenant URLs directly.
- Every new endpoint gets a cross-tenant isolation test (tenant A's key on tenant B's id returns 404).

**Code quality**
- TypeScript `strict`. Do not use `any` without a one-line comment explaining why. No floating promises.
- Do not disable a lint rule, skip a test or loosen a type to get green. Fix the cause or stop and ask.
- Add a dependency only when it is clearly needed, pin it in the lockfile, and prefer what the tech spec already lists. Never add an unmaintained library: check the last release date.
- Comments explain why, not what. No commented-out code, no TODO without context. Use `TODO(M3): …` with the milestone.
- Dashboard: use only tokens from `assets/tokens.css`, Lucide icons from `assets/icons`, and the fonts in `assets/fonts`. Follow the anti-slop checklist in `05-ui-ux/01-design-principles.md`. No gradients, glassmorphism, emoji or stock illustrations.

**Changing the design**
- Small, local deviations (naming, a helper, an extra index): do them and mention them in the commit body.
- Anything that changes behaviour, a schema, an API contract, a requirement or an ADR: stop and ask Ibrahim first. If he agrees, write `ADR-0NN` (next free number, same format as the existing ADRs), update the affected LLD/requirement text and the change history in `requirements/README.md`, and commit the docs together with the code.
- Negative invoice subtotals follow BR-57 (ADR-017, Q9 resolved 2026-12-12): total 0, remainder carried to the next invoice, alert when none follows.

## 7. Progress notes

At the end of each session and each milestone, append to `planning/progress.md`:

```
## YYYY-MM-DD: M<n> <short title>
- Done: …
- Measured: … (test counts, coverage, timings; only numbers you actually ran)
- Deviations from design: … (with ADR/commit refs) or "none"
- Open / blocked: …
- Next: …
```

Commit it with `docs(repo): progress note YYYY-MM-DD`.

## 8. When to stop and ask Ibrahim

- A design document is wrong, contradictory or missing something you need.
- A step needs a new external service, account, paid tool or system-level install (including installing a Node version or other toolchain).
- A test fails and you can't find the cause within reasonable effort. Report what you tried; do not paper over it.
- Anything that touches the VPS, a remote, GitHub, Stripe beyond test mode, or files outside this repository.
- Before deleting anything you did not create in this session.

Report honestly. Say "not run" or "failed" when that is the truth. Never claim a number (throughput, latency, coverage) that you did not measure.

## 9. Machine notes

- Dev laptop: 8 cores, 14 GB RAM, Docker 29 + Compose v2. The full stack (PG, ClickHouse, Redpanda, Redis) runs with the reduced dev memory limits from `infra/compose`. Run `pnpm stack:down` when you are done with a session.
- Spec runtime is Node.js 26 LTS with pnpm via corepack. Pin it with `.nvmrc` and `engines`. If the machine has a different Node version, ask Ibrahim how to install it. Don't lower the spec.
- Node 26 is installed with nvm (since 2026-12-11), but nvm's default alias stays 22 for other projects: run `nvm use` in the repo first. Node 25+ no longer bundles corepack, so corepack is installed globally under Node 26 and pnpm's version comes from `packageManager`.
