# Frezz-RCON-Bot

Discord + RCON bot for the Fred's Fights Mordhau servers. It replaces the old "Schweppes" bot.

- What we're building and how: [`docs/PLAN.md`](docs/PLAN.md)
- What the old bot did, and its bugs: [`docs/audit/`](docs/audit/)
- Updating an existing config: [configuration migration](docs/CONFIG-MIGRATION.md)
- Importing old bot data: [legacy importer](docs/IMPORT.md)
- Rules for everyone working on the repo (humans and AI agents): [`AGENTS.md`](AGENTS.md)

## Setup

For a first test deployment, follow [the test-server checklist](docs/TEST-SERVER.md).
It explains the placeholder configuration, Discord permissions and expected feature results.

1. Install Node.js 22 (see `.nvmrc`).
2. Install dependencies:
   ```sh
   npm ci
   ```
3. Copy `.env.example` to `.env` and fill in the real values. `.env` is git-ignored: never commit it.
   Copy `config.example.json` to `config.json` and edit it for your servers (also git-ignored).
   Each server needs an `RCON_PASSWORD_<SERVER ID>` line in `.env`; the bot lists anything missing at startup.
4. Run the bot in watch mode while developing:
   ```sh
   npm run dev
   ```

## Scripts

| Command             | What it does                                         |
| ------------------- | ---------------------------------------------------- |
| `npm run dev`       | Run from source, restarting on changes               |
| `npm run build`     | Compile the bot and legacy importer to `dist/`       |
| `npm run import:legacy -- --help` | Show compiled importer options (build first) |
| `npm start`         | Run the compiled bot from `dist/`                    |
| `npm run config:check` | Validate configuration offline, without starting the bot |
| `npm run lint`      | ESLint, plus a Prettier formatting check             |
| `npm run format`    | Fix formatting with Prettier                         |
| `npm run typecheck` | Type-check without building                          |
| `npm test`          | Run the tests once (`npm run test:watch` to keep on) |

`lint`, `typecheck` and `test` must pass before opening a PR; CI runs them on every PR.
