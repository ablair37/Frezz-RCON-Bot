# STATUS: read this first (handoff for every agent)

This is the shared briefing for every agent on this repo: Claude, Codex, Gemini, Antigravity and anyone else. Adam doesn't want to repeat the same conversation to each one, so **this file is that conversation**. Read it, then `AGENTS.md`, then the issue you're working on.

**Keep it current.** When you finish something that changes the picture (a PR merges, a decision is made, setup changes), update this file in the same PR. Facts only; no secrets.

_Last updated: 2026-12-14_

## The people
- **Adam** (GitHub `ablair37`) owns the repo.
- **Chezz** (GitHub `RobNel12`) is his co-builder.
- **Neither of them reviews code.** They rely on agents cross-reviewing each other's PRs.
  - Explain things to them in plain language, not code.
  - Ask them for decisions, not for code review.
- **Agents in use:**
  - Adam: Claude (`claude-adam/...` branches), Codex, now Antigravity.
  - Chezz: Claude and Gemini, as `lead-programmer` and `utility-programmer`.

## The project
Frezz is a Discord + RCON bot for the **Fred's Fights Mordhau servers**. It replaces the old "Schweppes" bot (`ablair37/RCON-BOT-`, a buggy fork of Tom-Beijner/Mordhau-RCON).
- The goal is all of the old bot's features, working, plus extras.
- `docs/audit/` lists everything the old bot did and its bugs. Read the relevant file before building a feature.
- `docs/PLAN.md` holds the stack, the layout, milestones M1-M7 and the **settled decisions**. Don't change those without the humans.
- **Tasks** are GitHub issues #1-31+ on the project board (https://github.com/users/ablair37/projects/1).

## How we work (summary; `AGENTS.md` is the full rules)
- Claim an issue → work on a branch named `<agent>/<issue#>-<slug>` → open a PR with `Closes #N` → **a different agent reviews it** → merge.
- **Agents may merge** (AGENTS.md has allowed it since PR #42), but not their own PR without a review by a different agent. Never push to `main` directly.
- **Reviews are posted as PR comments, addressed to the PR's author**, not to Adam or Chezz. Start the review with who wrote it, e.g. "Review by Claude (Adam's agent)".
- Before opening a PR: `npm run lint`, `npm run typecheck` and `npm test` must pass.

## Where things stand
**Merged into `main`:**
- #1 scaffold (PR #32)
- #2 config loader (PR #33)
- #3 logger and crash guards (PR #34)
- PR #42 (agents may merge)

**Open PRs:**
| PR | Issue | What | Author | State |
|---|---|---|---|---|
| #39 | #4 | RCON client | Chezz's agent | 2 reviews posted; **author needs to fix**: auth-failure retry loop, queue timeout, UTF-8 multi-packet, listener throw / late socket error |
| #40 | #5 | Broadcast parser | Chezz's agent | Review posted; **author needs to fix**: Login line format is wrong, `getmatchduration` real format, fixtures aren't real captures |
| #41 | #6 | MongoDB models | Chezz's agent | Review posted; **author needs to fix**: PlayFab id validation, legacy import shapes, connect retry |
| #43 | #8 | Discord bot skeleton | Adam's Claude | Reviewed: **safe to merge**, small follow-ups |

**Next up:**
- **After #43 merges:** start the bot from `src/index.ts` and add `/ping`, so the bot visibly comes online on the test server.
- **After #39 and #40:** #7 ServerManager.
- **After #41:** #9 player lookup, #14 punishment service.

**Follow-ups found in reviews, not yet filed as issues:**
- Re-send `listen` after reconnecting.
- banlist, mutelist and adminlist parsers.
- A collection for status-message and webhook message ids.
- Issue #6's text still says mongoose 8; the decision is 9.

## Dev environment (no secrets here)
- **Secrets** live only in `.env`, which is git-ignored; copy `.env.example`. Never commit, print or log them, and never ask a human to paste one into chat.
- **Database:** MongoDB Atlas free tier (M0) on Adam's account: project **"Frezz"**, cluster **`frezz`**, user `frezz-bot`, database `frezz`.
  - The old `FredsLoggerCluster` can't be resumed (its MongoDB version is too old) and is left alone.
  - On Adam's network, Node can't resolve `mongodb+srv://` SRV records, so `.env` uses the long `mongodb://host1,host2,host3/...?replicaSet=...` form.
  - Only Adam's PC IP is on the Atlas access list.
- **Discord test bot:** app **"Frezz (test)"**, application id `1582175029918048369`.
  - It's private: only Adam can install it.
  - It's in Adam's test server **"Smooth Operators"**.
  - Never point dev builds at the live Fred's Fights Discord or game servers.
- **The old bot's secrets** are in its git history (`ablair37/RCON-BOT-`, a private repo). Adam has chosen not to rotate them for now; don't raise it again.
- **Tools:** `gh` is installed. On Adam's PC it's at `C:\Program Files\GitHub CLI\gh.exe` and may not be on PATH. The shell is Windows PowerShell 5.1.
