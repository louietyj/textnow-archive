/** Queries behind the MCP tools. Every message comes with the period it falls in. */
import type { D1Like } from "./db.js";
import { normalizeContact, toIso } from "./extract.js";
import { periodOf, periods, type ClaimRow, type Period } from "./periods.js";

interface MessageRow {
  id: string;
  contact: string;
  contact_name: string | null;
  direction: number | null;
  sent_at: string;
  body: string;
  message_type: number | null;
  deleted: number;
}

export interface MessageOut {
  id: string;
  at: string;
  dir: "in" | "out" | null;
  body: string;
  p: number;
  seen_in: string[];
  deleted?: true;
}

const DIR = { 1: "in", 2: "out" } as const;

export class Reader {
  constructor(private db: D1Like, private now: () => Date = () => new Date()) {}

  async claims(contact: string | null): Promise<ClaimRow[]> {
    const { results } = await this.db.prepare(
      `SELECT scope, from_at, to_at, import_id, basis FROM coverage
       WHERE (scope = '*' OR scope = ?) AND import_id NOT IN (SELECT import_id FROM retracted)
       ORDER BY id`,
    ).bind(contact ?? "*").all<ClaimRow>();
    return results;
  }

  /** A number in any format, or a conversation name. */
  async resolveContact(input: string): Promise<{ contact: string; name: string | null }> {
    const asNumber = normalizeContact(input);
    const known = await this.db.prepare(
      `SELECT contact, name FROM conversations WHERE contact = ?1
       UNION ALL SELECT contact, contact_name FROM messages WHERE contact = ?1 LIMIT 1`,
    ).bind(asNumber).first<{ contact: string; name: string | null }>();
    if (known) return known;
    const { results } = await this.db.prepare(
      `SELECT DISTINCT contact, name FROM conversations WHERE name LIKE ?1
       UNION SELECT DISTINCT contact, contact_name FROM messages WHERE contact_name LIKE ?1 LIMIT 10`,
    ).bind(`%${input}%`).all<{ contact: string; name: string | null }>();
    const unique = [...new Map(results.map((r) => [r.contact, r])).values()];
    if (unique.length === 1) return unique[0];
    if (unique.length === 0) throw new Error(`No conversation matches "${input}".`);
    throw new Error(`"${input}" matches several conversations: ${unique.map((r) => `${r.name} (${r.contact})`).join(", ")}`);
  }

  private async seenIn(ids: string[]): Promise<Map<string, string[]>> {
    const { results } = await this.db.prepare(
      `SELECT message_id, journal_seq, source, import_id FROM sightings
       WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY journal_seq`,
    ).bind(JSON.stringify(ids)).all<{ message_id: string; journal_seq: number; source: string; import_id: string | null }>();
    const out = new Map<string, string[]>();
    for (const r of results) {
      const label = r.import_id ?? `${r.source}#${r.journal_seq}`;
      const list = out.get(r.message_id) ?? [];
      if (!list.includes(label)) list.push(label);
      out.set(r.message_id, list);
    }
    return out;
  }

  private async shape(rows: MessageRow[], list: Period[]): Promise<MessageOut[]> {
    const seen = await this.seenIn(rows.map((r) => r.id));
    return rows.map((r) => ({
      id: r.id,
      at: r.sent_at,
      dir: r.direction === 1 || r.direction === 2 ? DIR[r.direction] : null,
      body: r.body,
      p: periodOf(list, r.sent_at),
      seen_in: seen.get(r.id) ?? [],
      ...(r.deleted ? { deleted: true as const } : {}),
    }));
  }

  async conversation(input: string, opts: { before?: string; limit?: number }) {
    const { contact, name } = await this.resolveContact(input);
    const limit = opts.limit ?? 50;
    const before = opts.before ? toIso(opts.before) : "9999";
    const { results } = await this.db.prepare(
      "SELECT * FROM messages WHERE contact = ? AND sent_at < ? ORDER BY sent_at DESC LIMIT ?",
    ).bind(contact, before, limit + 1).all<MessageRow>();
    const more = results.length > limit;
    const page = results.slice(0, limit).reverse();
    const list = periods(await this.claims(contact));
    return {
      contact,
      name: name ?? page.find((m) => m.contact_name)?.contact_name ?? null,
      periods: list,
      messages: await this.shape(page, list),
      page: { limit, older: more ? { before: page[0].sent_at } : null },
    };
  }

  async search(query: string, opts: { contact?: string; since?: string; until?: string; limit?: number; before?: string }) {
    const limit = opts.limit ?? 20;
    const resolved = opts.contact ? await this.resolveContact(opts.contact) : null;
    // Each word must appear; quoting keeps FTS5 syntax characters literal.
    const match = query.split(/\s+/).filter(Boolean).map((w) => `"${w.replace(/"/g, '""')}"`).join(" ");
    if (!match) throw new Error("query is empty");
    const { results } = await this.db.prepare(
      `SELECT m.*, snippet(messages_fts, 0, '[', ']', '…', 12) AS snippet
       FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
       WHERE messages_fts MATCH ?1
         AND (?2 IS NULL OR m.contact = ?2) AND m.sent_at >= ?3 AND m.sent_at < ?4 AND m.sent_at < ?5
       ORDER BY m.sent_at DESC LIMIT ?6`,
    ).bind(
      match, resolved?.contact ?? null,
      opts.since ? toIso(opts.since) : "", opts.until ? toIso(opts.until) : "9999",
      opts.before ? toIso(opts.before) : "9999", limit + 1,
    ).all<MessageRow & { snippet: string }>();
    const more = results.length > limit;
    const rows = results.slice(0, limit);
    const list = periods(await this.claims(resolved?.contact ?? null));
    const shaped = await this.shape(rows, list);
    const names = await this.names(rows.map((r) => r.contact));
    return {
      query,
      scope: resolved ? { contact: resolved.contact, name: resolved.name } : "all conversations",
      periods: list,
      hits: rows.map((r, i) => {
        const hit: Partial<MessageOut> = { ...shaped[i] };
        delete hit.body; // the snippet stands in for it
        return { contact: r.contact, name: names.get(r.contact) ?? r.contact_name, ...hit, snippet: r.snippet };
      }),
      page: { limit, older: more ? { before: rows[rows.length - 1].sent_at } : null },
    };
  }

  private async names(contacts: string[]): Promise<Map<string, string | null>> {
    const { results } = await this.db.prepare(
      "SELECT contact, name FROM conversations WHERE contact IN (SELECT value FROM json_each(?))",
    ).bind(JSON.stringify([...new Set(contacts)])).all<{ contact: string; name: string | null }>();
    return new Map(results.map((r) => [r.contact, r.name]));
  }

  async conversations(opts: { limit?: number; before?: string }) {
    const limit = opts.limit ?? 50;
    const { results } = await this.db.prepare(
      `SELECT m.contact, MAX(m.sent_at) AS last_at, COUNT(*) AS messages,
              COALESCE(c.name, MAX(m.contact_name)) AS name,
              (SELECT body FROM messages x WHERE x.contact = m.contact ORDER BY sent_at DESC LIMIT 1) AS last_body
       FROM messages m LEFT JOIN conversations c ON c.contact = m.contact
       GROUP BY m.contact HAVING MAX(m.sent_at) < ?
       ORDER BY last_at DESC LIMIT ?`,
    ).bind(opts.before ? toIso(opts.before) : "9999", limit + 1).all<{
      contact: string; last_at: string; messages: number; name: string | null; last_body: string;
    }>();
    const more = results.length > limit;
    const rows = results.slice(0, limit);
    return {
      note: "messages counts what the archive holds, not what exists; read_conversation shows which periods are complete.",
      conversations: rows,
      page: { limit, older: more ? { before: rows[rows.length - 1].last_at } : null },
    };
  }

  /** Every sighting recorded after a journal cursor, for following new texts across sessions. */
  async recent(afterSeq: number, limit: number) {
    const { results } = await this.db.prepare(
      `SELECT s.journal_seq, s.source, m.* FROM sightings s JOIN messages m ON m.id = s.message_id
       WHERE s.journal_seq > ? ORDER BY s.journal_seq, m.sent_at LIMIT ?`,
    ).bind(afterSeq, limit).all<MessageRow & { journal_seq: number; source: string }>();
    const claimsByContact = new Map<string, Period[]>();
    const items = [];
    for (const r of results) {
      let list = claimsByContact.get(r.contact);
      if (!list) {
        list = periods(await this.claims(r.contact));
        claimsByContact.set(r.contact, list);
      }
      const p = periodOf(list, r.sent_at);
      items.push({
        seq: r.journal_seq, source: r.source, contact: r.contact, name: r.contact_name, id: r.id, at: r.sent_at,
        dir: r.direction === 1 || r.direction === 2 ? DIR[r.direction] : null, body: r.body,
        period_status: list[p].status,
      });
    }
    return {
      items,
      next_after_seq: results.length > 0 ? results[results.length - 1].journal_seq : afterSeq,
    };
  }

  async status() {
    const counts = await this.db.prepare(
      `SELECT (SELECT COUNT(*) FROM messages) AS messages,
              (SELECT COUNT(*) FROM messages WHERE authoritative = 0) AS notification_only,
              (SELECT COUNT(DISTINCT contact) FROM messages) AS conversations,
              (SELECT MAX(seq) FROM journal) AS journal_seq,
              (SELECT MAX(received_at) FROM journal WHERE kind = 'notif') AS last_notification_received`,
    ).first<Record<string, unknown>>();
    const { results: imports } = await this.db.prepare(
      `SELECT j.import_id, j.kind, MIN(j.received_at) AS received_at, COUNT(*) AS parts,
              (SELECT 1 FROM retracted r WHERE r.import_id = j.import_id) AS retracted
       FROM journal j WHERE j.kind IN ('har', 'ccpa') GROUP BY j.import_id ORDER BY received_at`,
    ).all<{ import_id: string; kind: string; received_at: string; parts: number; retracted: number | null }>();
    const all = periods(await this.claims(null));
    // When complete coverage of every conversation last ended: the HAR nudge keys off this.
    const lastComplete = all.filter((x) => x.status === "complete").at(-1)?.to ?? null;
    return {
      ...counts,
      periods_all_conversations: all,
      imports: imports.map((i) => ({ ...i, retracted: !!i.retracted })),
      days_since_complete_coverage: lastComplete
        ? Math.floor((this.now().getTime() - Date.parse(lastComplete)) / 86_400_000)
        : null,
    };
  }
}
