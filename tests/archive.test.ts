import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPhoneTitle, normalizeContact } from "../src/extract.js";
import { periodOf, periods, type ClaimRow } from "../src/periods.js";
import { Archive } from "../src/project.js";
import { Reader } from "../src/read.js";
import { buildServer } from "../src/mcp/server.js";
import worker from "../src/worker.js";
import { ccpaParts, harParts } from "../scripts/import.js";
import { testDb } from "./helpers/d1.js";

const NOW = new Date("2026-12-10T00:00:00Z");
const BASE = "https://www.textnow.com";

interface Msg { id: number; contact: string; date: string; text: string; dir?: number; name?: string }
const tn = (m: Msg) => ({
  id: m.id, contact_value: m.contact, e164_contact_value: m.contact, contact_name: m.name ?? m.contact,
  date: m.date, message: m.text, message_direction: m.dir ?? 1, message_type: 1, deleted: false,
});
const batch = (started: string, msgs: Msg[]) =>
  ({ url: `${BASE}/api/users/u/messages?start_message_id=0&direction=future&page_size=0`, started_at: started,
     body: { messages: msgs.map(tn) } });
const previews = (started: string, latest: Msg[]) =>
  ({ url: `${BASE}/api/v3/conversations/recent?page_size=16`, started_at: started,
     body: { result: latest.map((m) => ({ contact_value: m.contact, members: [{ name: m.name ?? m.contact }], preview: tn(m) })) } });
const thread = (started: string, contact: string, start: string, msgs: Msg[], size = 30) =>
  ({ url: `${BASE}/api/users/u/messages?contact_value=${encodeURIComponent(contact)}&start_message_id=${start}&direction=past&page_size=${size}&get_archived=1`,
     started_at: started, body: { messages: msgs.map(tn) } });
const har = (importId: string, responses: unknown[], part = 0) => JSON.stringify({ kind: "har", import_id: importId, part, responses });
const notif = (title: string, text: string, at: string) => JSON.stringify({ kind: "notif", title, text, posted_at: at });

const ALICE = "+16505550001";
const BOB = "+16505550002";
const a1: Msg = { id: 101, contact: ALICE, date: "2026-11-20T10:00:00Z", text: "lunch tomorrow?", name: "Alice" };
const a2: Msg = { id: 102, contact: ALICE, date: "2026-11-21T10:00:00Z", text: "sure, noon", dir: 2, name: "Alice" };
const b1: Msg = { id: 201, contact: BOB, date: "2026-11-25T09:00:00Z", text: "the cleaning is friday" };

function setup() {
  const db = testDb();
  return { db, archive: new Archive(db, () => NOW), reader: new Reader(db, () => NOW) };
}
const har1 = har("har-1", [batch("2026-12-01T00:00:00Z", [a1, a2, b1]), previews("2026-12-01T00:00:01Z", [a2, b1])]);

describe("normalizing", () => {
  it("turns numbers into E.164 and leaves the rest", () => {
    expect(normalizeContact("+1(907) 921-8628")).toBe("+19079218628");
    expect(normalizeContact("(650) 555-0001")).toBe("+16505550001");
    expect(normalizeContact("61746")).toBe("61746");
    expect(normalizeContact("Support@Enflick.com")).toBe("support@enflick.com");
    expect(isPhoneTitle("+1(907) 921-8628")).toBe(true);
    expect(isPhoneTitle("Humberto Junior")).toBe(false);
  });
});

describe("periods", () => {
  const claim = (from: string | null, to: string): ClaimRow => ({ scope: "*", from_at: from, to_at: to, import_id: "x", basis: "b" });

  it("is one incomplete period with no claims", () => {
    expect(periods([])).toEqual([{ p: 0, status: "incomplete", from: null, to: null, proven_complete_by: [] }]);
  });

  it("lists gaps between claims, merges overlaps, and ends incomplete", () => {
    const list = periods([claim("2026-01-05", "2026-01-10"), claim("2026-01-01", "2026-01-06"), claim("2026-02-01", "2026-02-10")]);
    expect(list.map((x) => [x.status, x.from, x.to])).toEqual([
      ["incomplete", null, "2026-01-01"],
      ["complete", "2026-01-01", "2026-01-10"],
      ["incomplete", "2026-01-10", "2026-02-01"],
      ["complete", "2026-02-01", "2026-02-10"],
      ["incomplete", "2026-02-10", null],
    ]);
    expect(list[1].proven_complete_by).toHaveLength(2);
    expect(periodOf(list, "2026-01-10")).toBe(1); // a complete period includes its end
    expect(periodOf(list, "2026-01-20")).toBe(2);
  });

  it("starts complete when a claim covers the whole conversation", () => {
    expect(periods([claim(null, "2026-01-10")])[0]).toMatchObject({ status: "complete", from: null });
  });
});

describe("HAR coverage", () => {
  it("claims all conversations for a batch that matches the previews", async () => {
    const { archive, reader } = setup();
    await archive.append(har1);
    const status = await reader.status();
    expect(status.periods_all_conversations.map((x) => x.status)).toEqual(["incomplete", "complete", "incomplete"]);
    expect(status.periods_all_conversations[1]).toMatchObject({ from: a1.date, to: "2026-12-01T00:00:00Z" });
  });

  it("does not trust a batch missing a message the previews show", async () => {
    const { archive, reader } = setup();
    await archive.append(har("h", [batch("2026-12-01T00:00:00Z", [a1, a2]), previews("2026-12-01T00:00:01Z", [a2, b1])]));
    expect((await reader.status()).periods_all_conversations.map((x) => x.status)).toEqual(["incomplete"]);
    // Previews still prove each conversation had nothing newer.
    const bob = await reader.conversation(BOB, {});
    expect(bob.periods[1]).toMatchObject({ status: "complete", from: b1.date });
  });

  it("claims a scrolled thread, but not from an empty page or a page in another number format", async () => {
    const { archive, reader } = setup();
    await archive.append(har("h", [
      thread("2026-12-01T00:00:00Z", ALICE, "99999999999999", [a2, a1]),
      thread("2026-12-01T00:00:00Z", "+1 650-555-0002", "99999999999999", []),
    ]));
    const alice = await reader.conversation(ALICE, {});
    expect(alice.periods[0]).toMatchObject({ status: "complete", from: null });
    const bob = await reader.conversation("Alice", {}).catch(() => null);
    expect(bob?.contact).toBe(ALICE); // resolves by name too
    expect((await reader.claims(BOB)).length).toBe(0);
  });

  it("splits a HAR file into parts, keeping only message responses", () => {
    const file = { log: { entries: [
      { startedDateTime: "2026-12-01T00:00:00.500Z", request: { url: batch("", []).url },
        response: { content: { text: JSON.stringify({ messages: [tn(a1)] }) } } },
      { startedDateTime: "2026-12-01T00:00:00Z", request: { url: `${BASE}/api/users/u/session` },
        response: { content: { text: "{\"secret\":1}" } } },
    ] } };
    const parts = harParts(file);
    expect(parts).toHaveLength(1);
    expect(parts[0].import_id).toBe("har-2026-12-01T00:00:00Z");
    expect(JSON.stringify(parts)).not.toContain("secret");
  });
});

describe("dedupe and provenance", () => {
  it("folds an earlier notification into the HAR message and keeps both sightings", async () => {
    const { archive, reader } = setup();
    await archive.append(notif("Alice", "lunch tomorrow?", "2026-11-20T10:00:03Z")); // name not yet known
    await archive.append(har1);
    const conv = await reader.conversation(ALICE, {});
    expect(conv.messages.map((m) => m.id)).toEqual(["101", "102"]);
    expect(conv.messages[0].seen_in).toEqual(["notif#1", "har-1"]);
  });

  it("attaches a later notification to a known message, matching a cut-short text", async () => {
    const { archive, reader } = setup();
    await archive.append(har1);
    await archive.append(notif("+1(650) 555-0002", "the cleaning is…", "2026-11-25T09:00:02Z"));
    const conv = await reader.conversation(BOB, {});
    expect(conv.messages).toHaveLength(1);
    expect(conv.messages[0].seen_in).toEqual(["har-1", "notif#2"]);
  });

  it("ties a notification titled with a name the HAR never mentions by its text, and learns the name", async () => {
    const { archive, reader } = setup();
    await archive.append(notif("Bobby", "the cleaning is friday", "2026-11-25T09:00:04Z"));
    await archive.append(har1); // Bob's conversation carries no name
    const conv = await reader.conversation(BOB, {});
    expect(conv.name).toBe("Bobby");
    expect(conv.messages).toHaveLength(1);
    expect(conv.messages[0].seen_in).toEqual(["notif#1", "har-1"]);
    await archive.append(notif("Bobby", "see you", "2026-12-05T08:00:00Z"));
    expect((await reader.conversation(BOB, {})).messages.map((m) => m.body)).toContain("see you");
  });

  it("keeps a notification nothing else saw, in an incomplete period", async () => {
    const { archive, reader } = setup();
    await archive.append(har1);
    await archive.append(notif("Alice", "running late", "2026-12-05T08:00:00Z"));
    const conv = await reader.conversation(ALICE, {});
    const late = conv.messages.find((m) => m.body === "running late")!;
    expect(late.id).toMatch(/^m_/);
    expect(conv.periods[late.p].status).toBe("incomplete");
  });

  it("ignores group summaries and repeated entries", async () => {
    const { archive, reader } = setup();
    expect((await archive.append(notif("TextNow", "3 new messages", "2026-12-05T08:00:00Z"))).observations).toBe(0);
    await archive.append(har1);
    expect((await archive.append(har1)).duplicate).toBe(true);
    expect((await reader.status()).messages).toBe(3);
  });

  it("matches data-package rows without ids to HAR rows by contact, time and text", async () => {
    const { archive, reader } = setup();
    const rows = [a1, a2].map(({ id: _id, ...m }) => {
      const r = tn({ id: 0, ...m }) as Record<string, unknown>;
      delete r.id;
      return r;
    });
    for (const p of ccpaParts(rows)) await archive.append(JSON.stringify(p));
    await archive.append(har1);
    const conv = await reader.conversation(ALICE, {});
    expect(conv.messages.map((m) => m.id)).toEqual(["101", "102"]);
    expect(conv.messages[0].seen_in).toEqual(["ccpa-2026-11-21T10:00:00Z", "har-1"]);
  });
});

describe("journal", () => {
  async function snapshot(db: ReturnType<typeof testDb>) {
    const q = (sql: string) => db.sqlite.prepare(sql).all();
    return {
      messages: q("SELECT id, tn_id, contact, contact_name, direction, sent_at, body, authoritative FROM messages ORDER BY id"),
      sightings: q("SELECT * FROM sightings ORDER BY message_id, journal_seq"),
      coverage: q("SELECT scope, from_at, to_at, journal_seq, basis FROM coverage ORDER BY id"),
      conversations: q("SELECT * FROM conversations ORDER BY contact"),
      fts: q("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'lunch'"),
    };
  }

  it("rebuilds to exactly what incremental applies produced", async () => {
    const { db, archive } = setup();
    await archive.append(notif("Alice", "lunch tomorrow?", "2026-11-20T10:00:03Z"));
    await archive.append(har1);
    await archive.append(notif("+16505550002", "see you", "2026-12-05T08:00:00Z"));
    const before = await snapshot(db);
    let r = await archive.rebuild({ reset: true, max: 2 });
    while (!r.done) r = await archive.rebuild({ afterSeq: r.next_after_seq, max: 2 });
    expect(await snapshot(db)).toEqual(before);
  });

  it("drops a retracted import on rebuild", async () => {
    const { archive, reader } = setup();
    await archive.append(har1);
    const out = await archive.append(JSON.stringify({ kind: "retract", import_id: "har-1" }));
    expect(out.needs_rebuild).toBe(true);
    await archive.rebuild({ reset: true, max: 50 });
    const status = await reader.status();
    expect(status.messages).toBe(0);
    expect(status.imports[0].retracted).toBe(true);
  });
});

describe("search", () => {
  it("returns the searched periods even with no hits", async () => {
    const { archive, reader } = setup();
    await archive.append(har1);
    const none = await reader.search("nothing-like-this", {});
    expect(none.hits).toEqual([]);
    expect(none.periods.map((x) => x.status)).toEqual(["incomplete", "complete", "incomplete"]);
    const hit = await reader.search("cleaning", {});
    expect(hit.hits[0]).toMatchObject({ contact: BOB, p: 1 });
    expect(hit.hits[0].snippet).toContain("[cleaning]");
  });
});

describe("MCP", () => {
  it("serves the read tools with instructions", async () => {
    const { archive, reader } = setup();
    await archive.append(har1);
    const [c, s] = InMemoryTransport.createLinkedPair();
    await buildServer(reader).connect(s);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(c);
    expect(client.getInstructions()).toContain("incomplete");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["archive_status", "list_conversations", "read_conversation", "recent", "search_texts"]);
    const res = (await client.callTool({ name: "read_conversation", arguments: { contact: "Alice" } })) as {
      content: { text: string }[];
    };
    expect(JSON.parse(res.content[0].text).messages).toHaveLength(2);
  });
});

describe("worker", () => {
  const env = () => ({ DB: testDb(), INGEST_TOKEN: "ing", ADMIN_TOKEN: "adm", MCP_AUTH_TOKEN: "mcp" });
  const post = (path: string, token: string, body: unknown) =>
    new Request(`https://x${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

  it("keeps each token to its route", async () => {
    const e = env();
    const n = { title: "Alice", text: "hi", posted_at: "2026-12-05T08:00:00Z" };
    expect((await worker.fetch(post("/ingest/notification", "ing", n), e)).status).toBe(200);
    expect((await worker.fetch(post("/ingest/batch", "ing", { kind: "har" }), e)).status).toBe(401);
    expect((await worker.fetch(post("/ingest/batch", "adm", { kind: "notif" }), e)).status).toBe(400);
    expect((await worker.fetch(post("/mcp", "ing", {}), e)).status).toBe(401);
  });

  it("fails closed without its secret, and accepts only notification fields from the phone", async () => {
    const e = { ...env(), INGEST_TOKEN: undefined };
    expect((await worker.fetch(post("/ingest/notification", "x", {}), e)).status).toBe(500);
    const ok = env();
    const sneaky = { kind: "har", title: "A", text: "hi", posted_at: 1764921600000, import_id: "fake" };
    expect((await worker.fetch(post("/ingest/notification", "ing", sneaky), ok)).status).toBe(200);
    const row = ok.DB.sqlite.prepare("SELECT kind, import_id FROM journal").get();
    expect(row).toEqual({ kind: "notif", import_id: null });
  });
});
