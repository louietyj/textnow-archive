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

## Phone (Tasker)

The logic lives in `tasker/textnow-archive.js`; the Tasker profile only runs it.

1. Grant Tasker notification access:
   `cmd notification allow_listener net.dinglisch.android.taskerm/.NotificationListenerService`
2. Put the script on the phone with `__INGEST_TOKEN__` replaced by `INGEST_TOKEN`, at
   `/sdcard/Tasker/textnow-archive.js` (compare `md5sum` on both ends). A file written from the shell
   is owned by `com.android.shell` in MediaProvider, and Tasker can't read it. Hand it to Tasker:
   `content update --uri content://media/external/file --bind owner_package_name:s:net.dinglisch.android.taskerm --where "_data='/storage/emulated/0/Tasker/textnow-archive.js'"`
3. Profile "TextNow Archive": Event → UI → Notification, Owner Application TextNow, **New Only off**
   (TextNow updates one notification per conversation, so later messages arrive as updates); task with
   one Code → JavaScript action, Path `/sdcard/Tasker/textnow-archive.js`.

Changing behaviour is editing the script and pushing it again; the profile stays as is.

## Development

```bash
npm install
npm test && npm run typecheck && npm run lint
npx wrangler d1 migrations apply textnow-archive --remote
npx wrangler deploy
```

Tests run on Node 22's `node:sqlite` standing in for D1, with the real migrations.
