/**
 * The journal and its projection. `append` records an entry and applies it; `rebuild` replays
 * the journal into empty derived tables through the same `apply`, so both paths agree.
 *
 * D1's free plan allows 50 queries per invocation and a batch counts as one, so `apply`
 * reads candidates with a couple of set queries and writes everything in one batch.
 */
import type { D1Like, D1StatementLike } from "./db.js";
import { extract, type EntryPayload, type Observation } from "./extract.js";

/** A notification and a message from an authoritative source are the same message within this. */
const MATCH_WINDOW_MS = 10 * 60 * 1000;

interface Row {
  id: string;
  tn_id: string | null;
  contact: string;
  contact_name: string | null;
  direction: number | null;
  sent_at: string;
  body: string;
  message_type: number | null;
  deleted: number;
  authoritative: number;
  exact_key: string | null;
}

export interface JournalEntry {
  seq: number;
  kind: string;
  import_id: string | null;
  payload: string;
}

export interface ApplyResult {
  seq: number;
  duplicate?: boolean;
  skipped?: string;
  observations: number;
  claims: number;
  needs_rebuild?: boolean;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const exactKey = (o: { contact: string; sentAt: string; body: string }) => `${o.contact}|${o.sentAt}|${o.body}`;
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
/** Notification text may be cut short; the full text starts with it. */
const sameBody = (full: string, notif: string) => {
  const a = squash(full);
  const b = squash(notif).replace(/…$/, "");
  return b.length > 0 && a.startsWith(b);
};
const ms = (iso: string) => Date.parse(iso);
const shift = (iso: string, delta: number) => new Date(ms(iso) + delta).toISOString();

const DERIVED = ["messages", "sightings", "coverage", "conversations", "retracted"];

export class Archive {
  constructor(private db: D1Like, private now: () => Date = () => new Date()) {}

  /** Record an entry in the journal (idempotent on its exact text), then apply it. */
  async append(payloadText: string): Promise<ApplyResult> {
    const payload = JSON.parse(payloadText) as EntryPayload;
    if (!payload || typeof payload !== "object" || !("kind" in payload)) throw new Error("payload needs a kind");
    const hash = await sha256(payloadText);
    const existing = await this.db.prepare("SELECT seq FROM journal WHERE sha256 = ?").bind(hash).first<{ seq: number }>();
    if (existing) return { seq: existing.seq, duplicate: true, observations: 0, claims: 0 };

    const importId = "import_id" in payload ? payload.import_id : null;
    const part = "part" in payload ? payload.part : null;
    const row = await this.db
      .prepare(
        "INSERT INTO journal (received_at, kind, import_id, part, payload, sha256) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq",
      )
      .bind(this.now().toISOString(), payload.kind, importId, part, payloadText, hash)
      .first<{ seq: number }>();
    return this.apply({ seq: row!.seq, kind: payload.kind, import_id: importId, payload: payloadText });
  }

  async apply(entry: JournalEntry): Promise<ApplyResult> {
    const payload = JSON.parse(entry.payload) as EntryPayload;
    if (entry.import_id && payload.kind !== "retract") {
      const gone = await this.db.prepare("SELECT 1 AS x FROM retracted WHERE import_id = ?").bind(entry.import_id).first();
      if (gone) return { seq: entry.seq, skipped: "retracted", observations: 0, claims: 0 };
    }
    const ex = extract(payload);
    if (ex.retract) {
      await this.db.prepare("INSERT OR IGNORE INTO retracted (import_id, journal_seq) VALUES (?, ?)")
        .bind(ex.retract, entry.seq).run();
      return { seq: entry.seq, observations: 0, claims: 0, needs_rebuild: true };
    }

    const source = payload.kind as Observation["source"];
    let observations = ex.observations;
    if (source === "notif") observations = await this.resolveNames(observations);

    const writes: D1StatementLike[] = [];
    if (source === "notif") {
      writes.push(...(await this.applyNotifications(observations, entry)));
    } else {
      writes.push(...(await this.applyAuthoritative(observations, entry)));
    }
    for (const c of ex.claims) {
      writes.push(this.db.prepare(
        "INSERT INTO coverage (scope, from_at, to_at, journal_seq, import_id, basis) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind(c.scope, c.from, c.to, entry.seq, entry.import_id ?? "", c.basis));
    }
    for (const c of ex.conversations) {
      writes.push(this.db.prepare(
        `INSERT INTO conversations (contact, name, last_at, last_body) VALUES (?, ?, ?, ?)
         ON CONFLICT (contact) DO UPDATE SET
           name = COALESCE(excluded.name, conversations.name),
           last_body = CASE WHEN excluded.last_at >= COALESCE(conversations.last_at, '') THEN excluded.last_body ELSE conversations.last_body END,
           last_at = MAX(COALESCE(excluded.last_at, ''), COALESCE(conversations.last_at, ''))`,
      ).bind(c.contact, c.name, c.lastAt, c.lastBody));
      if (c.name) {
        // Notifications titled with this name now belong to the number.
        writes.push(this.db.prepare("UPDATE messages SET contact = ?, contact_name = COALESCE(contact_name, ?) WHERE contact = ?")
          .bind(c.contact, c.name, `name:${c.name}`));
      }
    }
    if (writes.length > 0) await this.db.batch(writes);
    if (source !== "notif") {
      await this.reconcile(observations.map((o) => o.contact).concat(ex.conversations.map((c) => c.contact)));
      await this.reconcileNames(observations);
    }
    return { seq: entry.seq, observations: observations.length, claims: ex.claims.length };
  }

  /**
   * TextNow's website doesn't know the phone's contact names, so tie a name-titled notification by text:
   * one authoritative message with the same text nearby is that message, and the name joins its number.
   */
  private async reconcileNames(obs: Observation[]): Promise<void> {
    if (obs.length === 0) return;
    const times = obs.map((o) => o.sentAt).sort();
    const { results: loose } = await this.db.prepare(
      "SELECT * FROM messages WHERE authoritative = 0 AND contact LIKE 'name:%' AND sent_at BETWEEN ? AND ?",
    ).bind(shift(times[0], -MATCH_WINDOW_MS), shift(times[times.length - 1], MATCH_WINDOW_MS)).all<Row>();
    if (loose.length === 0) return;
    const writes: D1StatementLike[] = [];
    for (const n of loose) {
      const matches = obs.filter((o) => sameBody(o.body, n.body)
        && Math.abs(ms(o.sentAt) - ms(n.sent_at)) <= MATCH_WINDOW_MS);
      if (new Set(matches.map((o) => o.contact)).size !== 1) continue;
      const contact = matches[0].contact;
      const name = n.contact.slice("name:".length);
      writes.push(
        this.db.prepare(
          `INSERT INTO conversations (contact, name) VALUES (?, ?)
           ON CONFLICT (contact) DO UPDATE SET name = COALESCE(conversations.name, excluded.name)`,
        ).bind(contact, name),
        this.db.prepare("UPDATE messages SET contact = ?, contact_name = COALESCE(contact_name, ?) WHERE contact = ?")
          .bind(contact, name, n.contact),
      );
    }
    if (writes.length === 0) return;
    await this.db.batch(writes);
    await this.reconcile(obs.map((o) => o.contact));
  }

  /** A notification titled with a name gets the conversation's number when the name is unique. */
  private async resolveNames(obs: Observation[]): Promise<Observation[]> {
    const out: Observation[] = [];
    for (const o of obs) {
      if (!o.contact.startsWith("name:")) {
        out.push(o);
        continue;
      }
      const { results } = await this.db.prepare("SELECT contact FROM conversations WHERE name = ?")
        .bind(o.contactName).all<{ contact: string }>();
      out.push(results.length === 1 ? { ...o, contact: results[0].contact } : o);
    }
    return out;
  }

  private async newId(prefix: string, key: string): Promise<string> {
    return `m_${(await sha256(`${prefix}|${key}`)).slice(0, 12)}`;
  }

  private insertRow(r: Row): D1StatementLike {
    return this.db.prepare(
      `INSERT INTO messages (id, tn_id, contact, contact_name, direction, sent_at, body, message_type, deleted, authoritative, exact_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(r.id, r.tn_id, r.contact, r.contact_name, r.direction, r.sent_at, r.body, r.message_type, r.deleted,
      r.authoritative, r.exact_key);
  }

  private sighting(id: string, entry: JournalEntry, source: string): D1StatementLike {
    return this.db.prepare("INSERT OR IGNORE INTO sightings (message_id, journal_seq, source, import_id) VALUES (?, ?, ?, ?)")
      .bind(id, entry.seq, source, entry.import_id);
  }

  /** Re-key a row (e.g. a made-up id gaining TextNow's id), carrying its sightings along. */
  private rename(from: string, to: Row): D1StatementLike[] {
    return [
      this.db.prepare("DELETE FROM messages WHERE id = ?").bind(from),
      this.insertRow(to),
      this.db.prepare("UPDATE OR IGNORE sightings SET message_id = ? WHERE message_id = ?").bind(to.id, from),
      this.db.prepare("DELETE FROM sightings WHERE message_id = ?").bind(from),
    ];
  }

  /** HAR and data-package messages: matched by TextNow id, else by contact + time + text. */
  private async applyAuthoritative(obs: Observation[], entry: JournalEntry): Promise<D1StatementLike[]> {
    if (obs.length === 0) return [];
    const ids = [...new Set(obs.map((o) => o.tnId).filter((x): x is string => x !== null))];
    const keys = [...new Set(obs.map(exactKey))];
    const { results } = await this.db.prepare(
      `SELECT * FROM messages WHERE tn_id IN (SELECT value FROM json_each(?))
         OR (authoritative = 1 AND exact_key IN (SELECT value FROM json_each(?)))`,
    ).bind(JSON.stringify(ids), JSON.stringify(keys)).all<Row>();
    const byTn = new Map(results.filter((r) => r.tn_id).map((r) => [r.tn_id!, r]));
    const byKey = new Map(results.filter((r) => r.exact_key).map((r) => [r.exact_key!, r]));

    const writes: D1StatementLike[] = [];
    const created = new Map<string, Row>();
    for (const o of obs) {
      const key = exactKey(o);
      const known = (o.tnId && (byTn.get(o.tnId) ?? created.get(o.tnId))) || byKey.get(key) || created.get(key);
      if (!known) {
        const row: Row = {
          id: o.tnId ?? (await this.newId("msg", key)), tn_id: o.tnId, contact: o.contact, contact_name: o.contactName,
          direction: o.direction, sent_at: o.sentAt, body: o.body, message_type: o.messageType,
          deleted: o.deleted ? 1 : 0, authoritative: 1, exact_key: key,
        };
        writes.push(this.insertRow(row), this.sighting(row.id, entry, o.source));
        created.set(o.tnId ?? key, row);
        created.set(key, row);
        continue;
      }
      const merged: Row = {
        ...known,
        tn_id: known.tn_id ?? o.tnId,
        contact_name: o.contactName ?? known.contact_name,
        direction: known.direction ?? o.direction,
        message_type: known.message_type ?? o.messageType,
        deleted: known.deleted || o.deleted ? 1 : 0,
      };
      if (!known.tn_id && o.tnId) {
        merged.id = o.tnId;
        writes.push(...this.rename(known.id, merged));
      } else {
        writes.push(this.db.prepare(
          "UPDATE messages SET tn_id = ?, contact_name = ?, direction = ?, message_type = ?, deleted = ? WHERE id = ?",
        ).bind(merged.tn_id, merged.contact_name, merged.direction, merged.message_type, merged.deleted, known.id));
      }
      writes.push(this.sighting(merged.id, entry, o.source));
      if (merged.tn_id) byTn.set(merged.tn_id, merged);
      byKey.set(key, merged);
    }
    return writes;
  }

  /** A notification joins any message from the same contact with the same text nearby in time. */
  private async applyNotifications(obs: Observation[], entry: JournalEntry): Promise<D1StatementLike[]> {
    const writes: D1StatementLike[] = [];
    for (const o of obs) {
      const { results } = await this.db.prepare(
        "SELECT * FROM messages WHERE contact = ? AND sent_at BETWEEN ? AND ?",
      ).bind(o.contact, shift(o.sentAt, -MATCH_WINDOW_MS), shift(o.sentAt, MATCH_WINDOW_MS)).all<Row>();
      const match = results
        .filter((r) => sameBody(r.body, o.body))
        .sort((a, b) => Math.abs(ms(a.sent_at) - ms(o.sentAt)) - Math.abs(ms(b.sent_at) - ms(o.sentAt)))[0];
      if (match) {
        writes.push(this.sighting(match.id, entry, "notif"));
        continue;
      }
      const row: Row = {
        id: await this.newId("notif", exactKey(o)), tn_id: null, contact: o.contact, contact_name: o.contactName,
        direction: 1, sent_at: o.sentAt, body: o.body, message_type: null, deleted: 0, authoritative: 0, exact_key: null,
      };
      writes.push(this.insertRow(row), this.sighting(row.id, entry, "notif"));
    }
    return writes;
  }

  /** Fold notification-only rows into the authoritative message they turned out to be. */
  private async reconcile(contacts: string[]): Promise<void> {
    const list = JSON.stringify([...new Set(contacts)]);
    const { results: loose } = await this.db.prepare(
      "SELECT * FROM messages WHERE authoritative = 0 AND contact IN (SELECT value FROM json_each(?))",
    ).bind(list).all<Row>();
    if (loose.length === 0) return;
    const times = loose.map((r) => r.sent_at).sort();
    const { results: solid } = await this.db.prepare(
      `SELECT * FROM messages WHERE authoritative = 1 AND contact IN (SELECT value FROM json_each(?))
         AND sent_at BETWEEN ? AND ?`,
    ).bind(list, shift(times[0], -MATCH_WINDOW_MS), shift(times[times.length - 1], MATCH_WINDOW_MS)).all<Row>();

    const writes: D1StatementLike[] = [];
    for (const n of loose) {
      const target = solid
        .filter((s) => s.contact === n.contact && sameBody(s.body, n.body)
          && Math.abs(ms(s.sent_at) - ms(n.sent_at)) <= MATCH_WINDOW_MS)
        .sort((a, b) => Math.abs(ms(a.sent_at) - ms(n.sent_at)) - Math.abs(ms(b.sent_at) - ms(n.sent_at)))[0];
      if (!target) continue;
      writes.push(
        this.db.prepare("UPDATE OR IGNORE sightings SET message_id = ? WHERE message_id = ?").bind(target.id, n.id),
        this.db.prepare("DELETE FROM sightings WHERE message_id = ?").bind(n.id),
        this.db.prepare("DELETE FROM messages WHERE id = ?").bind(n.id),
      );
    }
    if (writes.length > 0) await this.db.batch(writes);
  }

  /**
   * Replay the journal. `reset` empties the projection first (and records every retraction up
   * front, so retracted imports are skipped on the way). Returns the cursor to continue from.
   */
  async rebuild(opts: { reset?: boolean; afterSeq?: number; max?: number }): Promise<{ next_after_seq: number; done: boolean; applied: number }> {
    if (opts.reset) {
      await this.db.batch([
        ...DERIVED.map((t) => this.db.prepare(`DELETE FROM ${t}`)),
        this.db.prepare("INSERT INTO messages_fts (messages_fts) VALUES ('delete-all')"),
        this.db.prepare(
          `INSERT OR IGNORE INTO retracted (import_id, journal_seq)
           SELECT json_extract(payload, '$.import_id'), seq FROM journal WHERE kind = 'retract'`,
        ),
      ]);
    }
    const after = opts.afterSeq ?? 0;
    const max = opts.max ?? 5;
    const { results } = await this.db.prepare(
      "SELECT seq, kind, import_id, payload FROM journal WHERE seq > ? AND kind != 'retract' ORDER BY seq LIMIT ?",
    ).bind(after, max).all<JournalEntry>();
    for (const e of results) await this.apply(e);
    const next = results.length > 0 ? results[results.length - 1].seq : after;
    return { next_after_seq: next, done: results.length < max, applied: results.length };
  }
}
