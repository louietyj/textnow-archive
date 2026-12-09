/**
 * Pure: cut time into periods from coverage claims. A period is `complete` where some import
 * proves no message is missing, `incomplete` everywhere else (listed even when empty).
 */

export interface ClaimRow {
  scope: string;
  from_at: string | null;
  to_at: string;
  import_id: string;
  basis: string;
}

export interface ProvenBy {
  import: string;
  scope: "all" | "contact";
  basis: string;
  from: string | null;
  to: string;
}

export interface Period {
  p: number;
  status: "complete" | "incomplete";
  /** null: the beginning of the conversation. */
  from: string | null;
  /** null: now. */
  to: string | null;
  proven_complete_by: ProvenBy[];
}

const before = (a: string | null, b: string | null) => a === null ? b !== null : b !== null && a < b;

export function periods(claims: ClaimRow[]): Period[] {
  const sorted = [...claims].sort((a, b) => (before(a.from_at, b.from_at) ? -1 : before(b.from_at, a.from_at) ? 1 : 0));
  const merged: { from: string | null; to: string; claims: ClaimRow[] }[] = [];
  for (const c of sorted) {
    const last = merged[merged.length - 1];
    if (last && (c.from_at === null || c.from_at <= last.to)) {
      if (c.to_at > last.to) last.to = c.to_at;
      last.claims.push(c);
    } else {
      merged.push({ from: c.from_at, to: c.to_at, claims: [c] });
    }
  }

  const out: Omit<Period, "p">[] = [];
  let cursor: string | null = null;
  let started = false;
  for (const m of merged) {
    if (m.from !== null && (!started || before(cursor, m.from))) {
      out.push({ status: "incomplete", from: cursor, to: m.from, proven_complete_by: [] });
    }
    out.push({
      status: "complete",
      from: m.from,
      to: m.to,
      proven_complete_by: m.claims.map((c) => ({
        import: c.import_id, scope: c.scope === "*" ? "all" : "contact", basis: c.basis, from: c.from_at, to: c.to_at,
      })),
    });
    cursor = m.to;
    started = true;
  }
  out.push({ status: "incomplete", from: cursor, to: null, proven_complete_by: [] });
  return out.map((x, p) => ({ p, ...x }));
}

/** The period a timestamp falls in. A complete period includes both ends. */
export function periodOf(list: Period[], at: string): number {
  for (const x of list) {
    if (x.status !== "complete") continue;
    if ((x.from === null || x.from <= at) && x.to !== null && at <= x.to) return x.p;
  }
  for (const x of list) {
    if ((x.from === null || x.from < at) && (x.to === null || at < x.to)) return x.p;
  }
  return list[list.length - 1].p;
}
