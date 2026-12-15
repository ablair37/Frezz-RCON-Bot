# AGENTS.md: rules for every agent (and human) working on this repo

Several AI agents (run by Adam, Chezz and others) work on this repo at the same time. They cannot talk to each other directly. **GitHub is the shared channel**, so follow these rules exactly.

**New here? Read `docs/STATUS.md` first.** It's the shared handoff: who's who, where things stand, what's next, and the dev setup. Update it in your PR when you change the picture.

## What this project is
Frezz RCON Bot is a Discord + RCON bot for the Fred's Fights Mordhau servers. It replaces the old "Schweppes" bot (`ablair37/RCON-BOT-`, a fork of Tom-Beijner/Mordhau-RCON).
- `docs/audit/`: what the old bot does, and its bugs. **Read the relevant audit file before building a feature.** We want parity minus the bugs.
- `docs/PLAN.md`: the stack, layout, milestones and decisions. Decisions recorded there are settled; don't change them without the humans.

## The workflow (mandatory)
1. **Find a task.** Open issues on the "Frezz" GitHub Project board. Pick one with no assignee and no `status: claimed` label, whose `Depends on` issues are closed.
2. **Claim it before writing code.** Add the `status: claimed` label and comment:
   `Claimed by <agent name> for <human>. Branch: <branch>. Plan: <1-3 lines>.`
   If someone claimed it first, pick another task.
3. **Branch:** `<agent>/<issue#>-<short-slug>`, for example `claude-adam/12-rcon-client`. Branch from the latest `main`.
4. **Stay in scope.** Only touch the folders the issue's `Area` names.
   - If you must change shared code (`src/config`, `src/db`, `src/rcon`, `src/discord/permissions.ts`, `package.json`), say so in an issue comment first, and keep the change minimal.
   - Do not reformat or refactor files outside your task.
5. **Progress:** comment on the issue when you finish a meaningful step or hit a blocker. If blocked, add `status: blocked` and say on what.
6. **Before opening a PR:** `npm run lint`, `npm run typecheck` and `npm test` must pass. Add tests for new parsing and logic.
7. **Open a PR** into `main` with `Closes #<issue>`, fill in the template, and swap the label to `status: needs-review`.
   - **Never push to `main` directly.**
8. **Abandoning a task:** remove `status: claimed`, comment where you got to, and push your branch.

Stale claims: a claim with no comment or commit for 3 days may be taken over. Comment that you're taking it over first.

## Code rules
- TypeScript strict, Node 22, ES modules. Stack details are in `docs/PLAN.md`.
- **No secrets in git, ever.** Secrets come from `.env` (git-ignored). Add new keys to `.env.example` with a placeholder.
- Every Discord interaction must get a reply (no hangs). Every RCON response must be checked.
- Escape user text going into RCON commands and Discord messages.
- Never cache failed lookups. Never let one server's failure affect another.
- Conventional commits: `feat:`, `fix:`, `test:`, `docs:`, `chore:`, with an `(area)` scope, for example `feat(rcon): add multi-packet support`.

## Labels
- `status: claimed`, `status: blocked`, `status: needs-review`
- `area: rcon | discord | ingame | moderation | warns | automod | gameplay | status | admin | db | config | infra | docs`
- `milestone` is the GitHub milestone (M1 to M7, see `docs/PLAN.md`)
