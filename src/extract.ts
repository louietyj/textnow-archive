/**
 * Pure: turns one journal entry into observations (messages seen), coverage claims (time
 * proven complete) and conversation facts. No database access, so rebuilds are deterministic.
 */

/** One sighting of a message by one source. */
export interface Observation {
  source: "notif" | "har" | "ccpa";
  tnId: string | null;
  contact: string;
  contactName: string | null;
  direction: number | null;
  sentAt: string;
  body: string;
  messageType: number | null;
  deleted: boolean;
}

export interface Claim {
  scope: string; // "*" or a contact
  from: string | null; // null: from the start of the conversation
  to: string;
  basis: string;
}

export interface ConversationFact {
  contact: string;
  name: string | null;
  lastAt: string | null;
  lastBody: string | null;
}

export interface Extracted {
  observations: Observation[];
  claims: Claim[];
  conversations: ConversationFact[];
  /** The import a retract entry withdraws. */
  retract?: string;
}

export interface HarResponse {
  url: string;
  started_at: string;
  body: unknown;
}

export type EntryPayload =
  | { kind: "notif"; title: string; text: string; posted_at: string | number }
  | { kind: "har"; import_id: string; part: number; responses: HarResponse[] }
  | { kind: "ccpa"; import_id: string; part: number; messages: unknown[]; claim?: { from: string | null; to: string } }
  | { kind: "retract"; import_id: string };

const PAGE_START = "99999999999999";

/** E.164 for phone-like values (US default), lowercased emails, anything else trimmed as-is. */
export function normalizeContact(raw: string): string {
  const value = raw.trim();
  if (value.includes("@")) return value.toLowerCase();
  if (/^[+\d\s().-]+$/.test(value)) {
    const digits = value.replace(/\D/g, "");
    if (value.startsWith("+")) return `+${digits}`;
    if (digits.length === 10) return `+1${digits}`;
    if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
    return digits; // short codes
  }
  return value;
}

/** Whether a notification title is a phone number (else it is a contact name). */
export function isPhoneTitle(title: string): boolean {
  return /^\+?[\d\s().-]{7,}$/.test(title.trim());
}

export function toIso(value: string | number): string {
  const ms = typeof value === "number" ? value : /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`Unrecognized time: ${value}`);
  // Whole seconds: TextNow's own times have none, and mixing forms breaks string comparison.
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

const str = (v: unknown): string | null => (v === undefined || v === null || v === "" ? null : String(v));
const num = (v: unknown): number | null => (v === undefined || v === null || v === "" ? null : Number(v));

/** A message object as TextNow's web API and data package spell it. */
export function fromTextNow(m: Record<string, unknown>, source: "har" | "ccpa"): Observation | null {
  const contactRaw = str(m.e164_contact_value) ?? str(m.contact_value);
  const date = str(m.date);
  if (!contactRaw || !date) return null;
  const contact = normalizeContact(contactRaw);
  const name = str(m.contact_name);
  return {
    source,
    tnId: str(m.id),
    contact,
    // Unsaved contacts are "named" by their number: that is no name.
    contactName: name && normalizeContact(name) !== contact ? name : null,
    direction: num(m.message_direction) ?? num(m.direction),
    sentAt: toIso(date),
    body: String(m.message ?? ""),
    messageType: num(m.message_type),
    deleted: m.deleted === true || m.deleted === 1 || m.deleted === "1",
  };
}

function messagesOf(body: unknown): Record<string, unknown>[] {
  const list = (body as { messages?: unknown })?.messages;
  return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
}

function previewsOf(body: unknown): Record<string, unknown>[] {
  const list = (body as { result?: unknown })?.result;
  return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
}

const minOf = (xs: string[]) => xs.reduce((a, b) => (b < a ? b : a));

function extractHar(responses: HarResponse[]): Extracted {
  const out: Extracted = { observations: [], claims: [], conversations: [] };
  const byId = new Map<string, Observation>();
  const add = (o: Observation) => {
    out.observations.push(o);
    if (o.tnId) byId.set(o.tnId, o);
  };

  let batch: { started: string; obs: Observation[] } | null = null;
  const previews: { started: string; obs: Observation }[] = [];
  const threads: { url: URL; started: string; obs: Observation[]; raw: number }[] = [];

  for (const r of responses) {
    const url = new URL(r.url);
    const started = toIso(r.started_at);
    if (/\/api\/v3\/conversations\/recent$/.test(url.pathname)) {
      for (const c of previewsOf(r.body)) {
        const preview = c.preview as Record<string, unknown> | undefined;
        const contact = str(c.contact_value);
        if (!contact) continue;
        const members = Array.isArray(c.members) ? (c.members as Record<string, unknown>[]) : [];
        const name = str(preview?.contact_name) ?? str(members[0]?.name);
        const obs = preview ? fromTextNow(preview, "har") : null;
        out.conversations.push({
          contact: normalizeContact(contact),
          name: name && normalizeContact(name) !== normalizeContact(contact) ? name : null,
          lastAt: obs?.sentAt ?? null,
          lastBody: obs?.body ?? null,
        });
        if (obs) {
          add(obs);
          previews.push({ started, obs });
        }
      }
    } else if (/\/api\/users\/[^/]+\/messages$/.test(url.pathname)) {
      const obs = messagesOf(r.body).map((m) => fromTextNow(m, "har")).filter((o): o is Observation => o !== null);
      obs.forEach(add);
      if (url.searchParams.get("start_message_id") === "0" && url.searchParams.get("direction") === "future"
          && !url.searchParams.has("contact_value")) {
        batch = { started, obs };
      } else if (url.searchParams.has("contact_value") && url.searchParams.get("direction") === "past") {
        threads.push({ url, started, obs, raw: messagesOf(r.body).length });
      }
    }
  }

  // Conversation previews: the newest message of each conversation, so nothing newer existed then.
  for (const p of previews) {
    if (p.obs.sentAt <= p.started) {
      out.claims.push({ scope: p.obs.contact, from: p.obs.sentAt, to: p.started, basis: "conversation preview" });
    }
  }

  // The batch the page loads by itself: every conversation, from its oldest message to capture time.
  // Trusted only when every preview inside that window is in it (a cut-off by count would fail this).
  const theBatch = batch as { started: string; obs: Observation[] } | null;
  if (theBatch && theBatch.obs.length > 0 && previews.length > 0) {
    const from = minOf(theBatch.obs.map((o) => o.sentAt));
    const ids = new Set(theBatch.obs.map((o) => o.tnId));
    const inWindow = previews.filter((p) => p.obs.sentAt >= from && p.obs.sentAt <= theBatch.started);
    if (inWindow.every((p) => ids.has(p.obs.tnId))) {
      out.claims.push({ scope: "*", from, to: theBatch.started, basis: "page-load batch, checked against previews" });
    }
  }

  // A thread scrolled back: contiguous from the oldest loaded message up to the page's starting point.
  for (const t of threads) {
    if (t.obs.length === 0) continue; // an empty page proves nothing: the contact format may not match
    const contact = normalizeContact(t.url.searchParams.get("contact_value") ?? "");
    if (!t.obs.every((o) => o.contact === contact)) continue;
    const start = t.url.searchParams.get("start_message_id") ?? "";
    const to = start === PAGE_START ? t.started : byId.get(start)?.sentAt ?? null;
    if (!to) continue;
    const size = Number(t.url.searchParams.get("page_size") ?? "0");
    const reachedStart = size > 0 && t.raw < size;
    out.claims.push({
      scope: contact,
      from: reachedStart ? null : minOf(t.obs.map((o) => o.sentAt)),
      to,
      basis: reachedStart ? "thread scrolled to its first message" : "thread page",
    });
  }

  // A HAR often holds the same response twice.
  const seen = new Set<string>();
  out.claims = out.claims.filter((c) => {
    const key = `${c.scope}|${c.from}|${c.to}|${c.basis}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
  return out;
}

function extractCcpa(p: Extract<EntryPayload, { kind: "ccpa" }>): Extracted {
  const observations = p.messages
    .map((m) => fromTextNow(m as Record<string, unknown>, "ccpa"))
    .filter((o): o is Observation => o !== null);
  const claims: Claim[] = p.claim
    ? [{ scope: "*", from: p.claim.from ? toIso(p.claim.from) : null, to: toIso(p.claim.to), basis: "data package" }]
    : [];
  return { observations, claims, conversations: [] };
}

function extractNotif(p: Extract<EntryPayload, { kind: "notif" }>): Extracted {
  const title = p.title.trim();
  const text = p.text.trim();
  // Group summaries ("3 new messages") carry no message.
  if (!title || !text || /^\d+ new messages?$/i.test(text)) return { observations: [], claims: [], conversations: [] };
  const phone = isPhoneTitle(title);
  return {
    observations: [{
      source: "notif",
      tnId: null,
      contact: phone ? normalizeContact(title) : `name:${title}`,
      contactName: phone ? null : title,
      direction: 1,
      sentAt: toIso(p.posted_at),
      body: text,
      messageType: null,
      deleted: false,
    }],
    claims: [],
    conversations: [],
  };
}

export function extract(payload: EntryPayload): Extracted {
  switch (payload.kind) {
    case "notif":
      return extractNotif(payload);
    case "har":
      return extractHar(payload.responses);
    case "ccpa":
      return extractCcpa(payload);
    case "retract":
      return { observations: [], claims: [], conversations: [], retract: payload.import_id };
  }
}
