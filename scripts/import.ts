/**
 * Send an import to the archive, or try it against an in-memory archive first.
 *
 *   tsx scripts/import.ts har <file.har> [--local]
 *   tsx scripts/import.ts ccpa <messages.json> [--from ISO] [--to ISO] [--local]
 *   tsx scripts/import.ts retract <import_id>
 *   tsx scripts/import.ts rebuild
 *
 * Remote runs need TEXTNOW_ARCHIVE_URL and TEXTNOW_ADMIN_TOKEN. --local applies the parts to
 * an in-memory database and prints archive_status, so nothing leaves the machine.
 *
 * From a HAR only TextNow's message and conversation-list responses are kept: never request
 * headers, cookies or anything else.
 */
import { readFileSync } from "node:fs";
import { Archive } from "../src/project.js";
import { Reader } from "../src/read.js";
import { toIso, type HarResponse } from "../src/extract.js";
import { testDb } from "../tests/helpers/d1.js";

const PART_MESSAGES = 200;

interface HarEntry {
  startedDateTime: string;
  request: { url: string };
  response: { content: { text?: string; encoding?: string; mimeType?: string } };
}

const KEEP = [/\/api\/users\/[^/]+\/messages\?/, /\/api\/v3\/conversations\/recent(\?|$)/];

export function harParts(har: { log: { entries: HarEntry[] } }): Record<string, unknown>[] {
  const responses: HarResponse[] = [];
  for (const e of har.log.entries) {
    if (!KEEP.some((re) => re.test(e.request.url))) continue;
    const c = e.response.content;
    if (!c.text) continue;
    const text = c.encoding === "base64" ? Buffer.from(c.text, "base64").toString("utf8") : c.text;
    try {
      responses.push({ url: e.request.url, started_at: e.startedDateTime, body: JSON.parse(text) });
    } catch {
      // not JSON: skip
    }
  }
  const isBatch = (r: HarResponse) => /start_message_id=0&direction=future/.test(r.url) && !/contact_value=/.test(r.url);
  const isList = (r: HarResponse) => /conversations\/recent/.test(r.url);
  const batch = responses.find(isBatch);
  const importId = `har-${toIso((batch ?? responses[0]).started_at)}`;

  // Part 0 holds the batch with every conversation-list page: the batch is checked against them.
  const parts: HarResponse[][] = [responses.filter((r) => isBatch(r) || isList(r))];
  let current: HarResponse[] = [];
  let count = 0;
  for (const r of responses.filter((x) => !isBatch(x) && !isList(x))) {
    const n = ((r.body as { messages?: unknown[] }).messages ?? []).length;
    if (count + n > PART_MESSAGES && current.length > 0) {
      parts.push(current);
      current = [];
      count = 0;
    }
    current.push(r);
    count += n;
  }
  if (current.length > 0) parts.push(current);
  return parts.map((responses, part) => ({ kind: "har", import_id: importId, part, responses }));
}

export function ccpaParts(messages: Record<string, unknown>[], from?: string, to?: string): Record<string, unknown>[] {
  const dates = messages.map((m) => String(m.date)).sort();
  const importId = `ccpa-${toIso(to ?? dates[dates.length - 1])}`;
  const claim = { from: from ?? dates[0], to: to ?? dates[dates.length - 1] };
  const parts = [];
  for (let i = 0; i * PART_MESSAGES < messages.length; i++) {
    parts.push({
      kind: "ccpa", import_id: importId, part: i,
      messages: messages.slice(i * PART_MESSAGES, (i + 1) * PART_MESSAGES),
      ...(i === 0 ? { claim } : {}),
    });
  }
  return parts;
}

async function post(path: string, body: unknown): Promise<unknown> {
  const url = process.env.TEXTNOW_ARCHIVE_URL;
  const token = process.env.TEXTNOW_ADMIN_TOKEN;
  if (!url || !token) throw new Error("set TEXTNOW_ARCHIVE_URL and TEXTNOW_ADMIN_TOKEN, or pass --local");
  const res = await fetch(new URL(path, url), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = await res.json();
  if (!res.ok) throw new Error(`${path} ${res.status}: ${JSON.stringify(out)}`);
  return out;
}

async function send(parts: Record<string, unknown>[], local: boolean): Promise<void> {
  if (local) {
    const db = testDb();
    const archive = new Archive(db);
    for (const p of parts) console.log(JSON.stringify(await archive.append(JSON.stringify(p))));
    console.log(JSON.stringify(await new Reader(db).status(), null, 1));
    return;
  }
  for (const p of parts) console.log(JSON.stringify(await post("/ingest/batch", p)));
}

async function rebuild(): Promise<void> {
  let r = (await post("/admin/rebuild", { reset: true })) as { next_after_seq: number; done: boolean };
  while (!r.done) {
    r = (await post("/admin/rebuild", { after_seq: r.next_after_seq })) as typeof r;
    console.log(JSON.stringify(r));
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const local = args.includes("--local");
  switch (args[0]) {
    case "har":
      return send(harParts(JSON.parse(readFileSync(args[1], "utf8"))), local);
    case "ccpa":
      return send(ccpaParts(JSON.parse(readFileSync(args[1], "utf8")), flag("--from"), flag("--to")), local);
    case "retract": {
      console.log(JSON.stringify(await post("/ingest/batch", { kind: "retract", import_id: args[1] })));
      return rebuild();
    }
    case "rebuild":
      return rebuild();
    default:
      throw new Error("usage: import.ts har|ccpa <file> [--local] | retract <import_id> | rebuild");
  }
}

if (process.argv[1]?.endsWith("import.ts")) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
