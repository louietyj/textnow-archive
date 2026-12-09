# textnow-archive

A Cloudflare Worker that keeps an archive of one person's TextNow texts and serves it to Claude
over MCP. TextNow offers no export or API, so the archive is assembled from what can be had
without automating TextNow itself:

- **Phone notifications.** Tasker posts each incoming TextNow notification. Incoming texts only,
  best effort: a notification can be skipped or swallowed.
- **HAR exports** of textnow.com/messaging, saved by hand from the browser's DevTools. The page
  loads about 21 days of every conversation, both directions, plus the conversation list.
- **TextNow's data export** (a CCPA access request): `messages.json`, the full history.

## Incomplete by design, and says where

Every import records what it *proves complete*, not just which messages it held:

| Source | Proves complete |
|---|---|
| Data export | every conversation, first to last message in the export |
| HAR, page-load batch | every conversation, oldest message in the batch to capture time (only if it matches the conversation list) |
| HAR, scrolled thread | that conversation, oldest message loaded to capture time |
| HAR, conversation list | each conversation: nothing newer than its latest message, up to capture time |
| Notifications | nothing |

Read results cut time into `periods`, `complete` or `incomplete`, listed before any message, empty
ones included. Each message names its period (`p`) and every import that saw it (`seen_in`). A
message absent from a complete period did not exist; absence from an incomplete one means nothing.

## Journal

Every write is appended to `journal` and never changed. The other tables are a projection of it
(`src/project.ts`): rebuilding replays the journal through the same code that applies new entries.
Withdrawing an import is another entry (`retract`) followed by a rebuild.

## Routes

| Route | Token | |
|---|---|---|
| `POST /ingest/notification` | `INGEST_TOKEN` | `{title, text, posted_at}` from the phone |
| `POST /ingest/batch` | `ADMIN_TOKEN` | an import part (`scripts/import.ts` builds them) |
| `POST /admin/rebuild` | `ADMIN_TOKEN` | `{reset?, after_seq?, max?}`, a few entries per call |
| `POST /mcp` | `MCP_AUTH_TOKEN` | `read_conversation`, `search_texts`, `list_conversations`, `recent`, `archive_status` |

## Importing

```bash
npm run import -- har export.har --local    # try it in memory first
TEXTNOW_ARCHIVE_URL=... TEXTNOW_ADMIN_TOKEN=... npm run import -- har export.har
npm run import -- ccpa messages.json [--from ISO] [--to ISO]
npm run import -- retract <import_id>       # then rebuilds
```

From a HAR only the message and conversation-list responses are kept; request headers and
cookies never leave the machine.

## Development

```bash
npm install
npm test && npm run typecheck && npm run lint
npx wrangler d1 migrations apply textnow-archive --remote
npx wrangler deploy
```

Tests run on Node 22's `node:sqlite` standing in for D1, with the real migrations.
