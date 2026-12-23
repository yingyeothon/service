# Repository Instructions

## Project Shape

- `yingyeothon/service`: contest-support services deployed with Serverless Framework 4 on AWS (`ap-northeast-2`, `AWS_PROFILE=yyt`). Five stacks — `services/{auth,console,topic,match,state}` — plus shared `packages/*`, the console SPA in `apps/console-web`, a Go CLI in `cli/`, the Go realtime gateway in `gateway/`, and the Go debug collector in `tracer/` (live on dev and prod — `docs/tracer.md`; its agent skill is `cli/skills/tracer-debug`, embedded in `yyt` and installed with `yyt skill install tracer-debug`).
- Source of truth, in order: `docs/decisions.md` (confirmed product/tech decisions) → `todo/index.md` (progress + next work; **`todo/` is gitignored and machine-local** — it may mention infra details) → `todo/NN-*.md` (per-area checklists) → `docs/auth-game-contract.md` (JWT contract shared with tslib games).
- Sibling repo `~/git/yyt.life/tslib` (`@yingyeothon/*`) owns game-loop libraries; this repo must stay compatible with its JWT/WebSocket contracts but never duplicates its code.
- All documentation, `rules/`, and code comments are written in English: concise, facts only. Chat with the user may be in Korean.
- **This repo is PUBLIC.** Secrets and infra identifiers (stateful host, DB/account names) never go into source, docs, examples, or commits. Policy: `docs/secrets.md` (mandatory, enforced by hooks). Machine-local config lives in gitignored `local/`; `todo/` is gitignored too.

## Required Rule Lookup

- Before non-trivial work, open `rules/index.md` and the relevant rule files.
- Keep this file short; reusable lessons go in `rules/`.
- After each completed task: update `todo/index.md` (status table, progress log, next work), tick the checklist in the area doc, and add lessons to `rules/*.md`.

## Essential Commands

- `pnpm install && pnpm -r build && pnpm test` — build (runs `prisma generate`) + vitest; with Docker present the MariaDB testcontainers suite runs too, without it those tests skip.
- `pnpm lint && pnpm format:check && pnpm typecheck` — CI gates.
- `scripts/deploy.sh <service> <stage>` — deploy one stack (`dev` for verification, `prod` on request only).
- `scripts/smoke/*.mjs`, `wscat -s bearer -s <jwt>` — manual verification against `dev`.
- `cd cli && go test ./... && go build ./...` — CLI.
- `cd tracer && gofmt -l . && go vet ./... && go vet -tags dev ./... && go test -race ./... && go test -tags dev ./cmd/...` — tracer.

## Non-Negotiables

- Decisions in `docs/decisions.md` are settled; change the doc first, then the code.
- Runtime state lives in self-hosted Redis (TCP, per-service ACL user) with a `{service}:{stage}:` prefix; durable data lives in the self-hosted MySQL database owned by console (others read-only); schema is Prisma-managed and migrates at deploy time (`scripts/migrate.sh`) — `rules/data.md`.
- Identity comes only from verified JWT claims / sessions; never log tokens, OAuth codes, or secrets — `rules/security.md`.
- Every task: tests → manual verification on `dev` → adversarial review by fresh-context subagents (three; one for a docs-only change that alters no security or deployment rule) → update rules/todo → commit to `main` and push — `rules/workflow.md`, `CONTRIBUTING.md`. Git hooks (`scripts/git-hooks/`, enabled by `pnpm install` via `prepare`) run gitleaks plus an identifier grep fed by gitignored `local/identifiers.txt` (`scripts/local-identifiers.sh`) on commit and push; never bypass them with `--no-verify`.

## Session Start

- This repo keeps no `.claude/handover.md`, so do not look for one. On "이어서 진행" / "잔여 작업 진행", go straight to `todo/index.md` → "Next work" and start the next unfinished area doc without asking for confirmation.
