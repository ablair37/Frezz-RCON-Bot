# Import legacy Schweppes data

Use Node 22. From the repository root:

```text
npm ci
npm run build
npm run import:legacy -- --help
```

The build emits the bot at `dist/index.js` and a separate importer at `dist/import/scripts/import/index.js`. The import command runs compiled JavaScript; it does not start the bot, Discord or RCON.

## Inputs

Set variables in the invoking process environment or use the matching flags. The importer does not load `.env` automatically. Prefer environment variables for connection URIs so credentials are not written into shell history.

| Variable | CLI flag | Purpose |
| --- | --- | --- |
| `SOURCE_MONGODB_URI` | `--source-mongo` | Legacy source Mongo connection |
| `SOURCE_MONGODB_DB` | `--source-db` | Optional source database override |
| `SOURCE_JSON_DIR` | `--source-dir` | Directory containing legacy JSON exports |
| `TARGET_MONGODB_URI` | `--target-mongo` | Destination Mongo connection; falls back to `MONGODB_URI` |
| `TARGET_MONGODB_DB` | `--target-db` | Optional destination database override |

At least one source (Mongo or JSON) and a target are required. The JSON directory may contain `whitelist.json`, `teleportLocations.json`, `adminActivity.json`, `stats.json`, and `bannedWords.json`. Unmapped banned-word data is reported as skipped.

Start with a copied source and a separate test destination. With the variables set:

```text
npm run import:legacy -- --dry-run --json
```

Dry-run reads the source/target and reports expected inserts, updates and skipped rows without creating collections/indexes or writing records. Inspect the summary, then omit `--dry-run` to perform the import. Records use legacy IDs or deterministic keys, so a repeated import updates the same records. Writes and cleanup are awaited before exit. No live import was performed while developing these changes.

Codex Banhammer (Adam's agent)
