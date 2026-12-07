/** The LIQUIDATION REPORT tabs (0304, D462) — pure, no I/O.
 *
 *  Newest first: every fund paid into the account opens a block — the fund,
 *  the payments after it (oldest to newest), a BALANCE row, a blank row. Rows
 *  arrive from `ops_acct.liquidation_sheet_rows()` already in ledger order
 *  (date, money in before money out, trx number).
 */

export interface LiquidationRow {
  trx_no: string; trx_date: string; account: string; direction: "IN" | "OUT"; amount: number;
  description: string | null; type: string | null; vendor: string | null; project: string | null;
  status: string; transfer_id: string | null; pr_line_nos: string[]; po_nos: string[]; links: string[];
}

export const LIQUIDATION_TABS: { tab: string; accounts: string[] }[] = [
  { tab: "LIQUIDATION REPORT", accounts: ["BCA 271"] },
  { tab: "LIQUIDATION REPORT BNI 325", accounts: ["BNI 325"] },
  { tab: "LIQUIDATION REPORT PETTY CASH", accounts: ["PETTY CASH"] },
  { tab: "LIQUIDATION REPORT JENIUS", accounts: ["JENIUS", "JENIUS CARDS"] },
];

/** The sheet row the first block starts on, and how many columns it fills (A–O;
 *  hidden O held the old task's per-block hashes and is cleared). */
export const FIRST_ROW = 7;
export const COLUMNS = 15;
const PROOF = 10;

export interface SheetCell {
  userEnteredValue?: { stringValue: string } | { numberValue: number };
  textFormatRuns?: { startIndex: number; format: { link?: { uri: string } } }[];
}

export interface LiquidationGrid {
  rows: { values: SheetCell[] }[];
  balance: number; fundsIn: number; totalIn: number; paidOut: number; totalOut: number;
}

type Value = string | number | null;

/** A sheet date: days since 1899-12-30. */
export function serialDay(iso: string): number {
  return Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000) + 25_569;
}

function cell(v: Value): SheetCell {
  if (v === null || v === "") return {};
  return { userEnteredValue: typeof v === "number" ? { numberValue: v } : { stringValue: v } };
}

/** `NONE`, `Proof`, or `Proof 1 · 2 · 3`, each number its own link. */
export function proofCell(links: string[]): SheetCell {
  if (links.length === 0) return cell("NONE");
  if (links.length === 1) {
    return { ...cell("Proof"), textFormatRuns: [{ startIndex: 0, format: { link: { uri: links[0] } } }] };
  }
  let text = "Proof 1";
  const runs: NonNullable<SheetCell["textFormatRuns"]> = [{ startIndex: 0, format: { link: { uri: links[0] } } }];
  links.slice(1).forEach((uri, i) => {
    runs.push({ startIndex: text.length, format: {} });
    text += " · ";
    runs.push({ startIndex: text.length, format: { link: { uri } } });
    text += String(i + 2);
  });
  return { ...cell(text), textFormatRuns: runs };
}

/** `pr-26-12-01_01-L04`, or `pr-26-12-01_01 · L01, L02` for several of one PR. */
export function prText(lines: string[]): string {
  const byPr = new Map<string, string[]>();
  for (const l of [...lines].sort()) {
    const pr = l.replace(/-L\d+$/, "");
    byPr.set(pr, [...(byPr.get(pr) ?? []), l]);
  }
  return [...byPr].map(([pr, ls]) =>
    ls.length === 1 ? ls[0] : `${pr} · ${ls.map((l) => l.slice(pr.length + 1)).join(", ")}`).join("\n");
}

export function buildLiquidation(all: LiquidationRow[], accounts: string[]): LiquidationGrid {
  const mine = all.filter((r) => accounts.includes(r.account));
  /* Both legs of a transfer inside the group (JENIUS ↔ JENIUS CARDS) are no
     money in or out of it. */
  const legs = new Map<string, Set<string>>();
  for (const r of mine) {
    if (r.transfer_id) legs.set(r.transfer_id, (legs.get(r.transfer_id) ?? new Set()).add(r.direction));
  }
  const rows = mine.filter((r) => !(r.transfer_id && legs.get(r.transfer_id)?.size === 2));

  const g = { balance: 0, fundsIn: 0, totalIn: 0, paidOut: 0, totalOut: 0 };
  const blocks: { head: LiquidationRow | null; no: number; rows: { r: LiquidationRow; balance: number }[]; end: number }[] = [];
  for (const r of rows) {
    const amount = Number(r.amount);
    if (r.direction === "IN") {
      g.fundsIn++; g.totalIn += amount; g.balance += amount;
      blocks.push({ head: r, no: g.fundsIn, rows: [], end: 0 });
    } else {
      g.paidOut++; g.totalOut += amount; g.balance -= amount;
      // A payment before any fund still has to be seen.
      if (blocks.length === 0) blocks.push({ head: null, no: 0, rows: [], end: 0 });
    }
    const b = blocks[blocks.length - 1];
    b.rows.push({ r, balance: g.balance });
    b.end = g.balance;
  }

  const line = (v: Value[], proof?: SheetCell): { values: SheetCell[] } => {
    const values = Array.from({ length: COLUMNS }, (_, i) => cell(v[i] ?? null));
    if (proof) values[PROOF] = proof;
    return { values };
  };
  const out: { values: SheetCell[] }[] = [];
  [...blocks].reverse().forEach((b, newest) => {
    let n = 0;
    for (const { r, balance } of b.rows) {
      const what = (accounts.length > 1 ? `[${r.account}] ` : "") + (r.description ?? "");
      const day = serialDay(r.trx_date);
      out.push(r === b.head
        ? line([`#${b.no}`, day, r.trx_no, `FUND IN #${b.no} — ${what}${newest === 0 ? " (RUNNING)" : ""}`,
                r.type, null, null, Number(r.amount), null, balance, null, null, null, r.status], proofCell(r.links))
        : line([++n, day, r.trx_no, what, r.type, r.vendor, r.project, null, Number(r.amount), balance, null,
                prText(r.pr_line_nos), [...r.po_nos].sort().join(", "), r.status], proofCell(r.links)));
    }
    out.push(line([null, null, null, "BALANCE", null, null, null, null, null, b.end]), line([]));
  });
  return { rows: out, ...g };
}
