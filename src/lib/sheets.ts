import "server-only";
import { googleAccessToken } from "@/lib/drive";

/** Google Sheets, as the Drive service account (D454).
 *
 *  Only what the PR recap sync needs: the tab titles, one tab's values as the
 *  office sees them, and a batch of single-cell writes. The workbook must be
 *  shared with the service account (`GOOGLE_SERVICE_ACCOUNT_EMAIL`) as an
 *  editor — `drive.file` does not reach a file the app did not make, which is
 *  why this asks for the `spreadsheets` scope instead.
 */

const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const API = "https://sheets.googleapis.com/v4/spreadsheets";

export class SheetsError extends Error {
  constructor(public stage: string, public status: number, message: string) {
    super(message);
  }
}

async function call<T>(stage: string, token: string, url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const text = await res.text();
    let message = text;
    try { message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text; } catch { /* text */ }
    throw new SheetsError(stage, res.status, message);
  }
  return res.json() as Promise<T>;
}

export async function sheetsToken(): Promise<string> {
  return googleAccessToken(SCOPE);
}

export async function tabTitles(token: string, spreadsheetId: string): Promise<string[]> {
  const out = await call<{ sheets?: { properties: { title: string } }[] }>(
    "titles", token, `${API}/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties.title`);
  return (out.sheets ?? []).map((s) => s.properties.title);
}

/** Formatted values (`Rp1,535,430`, `11/02/2026`, `TRUE`), as the office reads them. */
export async function tabValues(token: string, spreadsheetId: string, tab: string): Promise<string[][]> {
  const range = encodeURIComponent(`'${tab.replace(/'/g, "''")}'!A1:AZ2000`);
  const out = await call<{ values?: string[][] }>(
    "values", token, `${API}/${encodeURIComponent(spreadsheetId)}/values/${range}?valueRenderOption=FORMATTED_VALUE`);
  return out.values ?? [];
}

export interface CellWrite { tab: string; a1: string; value: string }

export async function writeCells(token: string, spreadsheetId: string, writes: CellWrite[]): Promise<number> {
  if (writes.length === 0) return 0;
  const out = await call<{ totalUpdatedCells?: number }>(
    "write", token, `${API}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`, {
      method: "POST",
      body: JSON.stringify({
        valueInputOption: "RAW",
        data: writes.map((w) => ({ range: `'${w.tab.replace(/'/g, "''")}'!${w.a1}`, values: [[w.value]] })),
      }),
    });
  return out.totalUpdatedCells ?? 0;
}

/* ── the LIQUIDATION REPORT tabs (0304, D462) ─────────────────────────────── */

export interface LiquidationTabState { sheetId: number; rowCount: number; hash: string; usedRows: number }

/** Where each tab is, the hash of what it holds (hidden O4), and how far down
 *  its blocks reach. A missing tab is missing from the map, never made. */
export async function liquidationState(token: string, spreadsheetId: string, tabs: string[]):
  Promise<Map<string, LiquidationTabState>> {
  const id = encodeURIComponent(spreadsheetId);
  const meta = await call<{ sheets?: { properties: { sheetId: number; title: string; gridProperties: { rowCount: number } } }[] }>(
    "titles", token, `${API}/${id}?fields=sheets.properties(sheetId,title,gridProperties.rowCount)`);
  const found = tabs.flatMap((t) => (meta.sheets ?? []).map((s) => s.properties).filter((p) => p.title === t));
  const out = new Map<string, LiquidationTabState>();
  if (found.length === 0) return out;
  const q = found.flatMap((p) => [`'${p.title}'!O4`, `'${p.title}'!A7:O`])
    .map((r) => `ranges=${encodeURIComponent(r)}`).join("&");
  const got = await call<{ valueRanges: { values?: string[][] }[] }>("values", token, `${API}/${id}/values:batchGet?${q}`);
  found.forEach((p, i) => out.set(p.title, {
    sheetId: p.sheetId, rowCount: p.gridProperties.rowCount,
    hash: got.valueRanges[2 * i].values?.[0]?.[0] ?? "",
    usedRows: got.valueRanges[2 * i + 1].values?.length ?? 0,
  }));
  return out;
}

/** Every block, from row 7, in one all-or-nothing batch. Values and links only:
 *  the tab's look is its own (conditional formats). Rows left from a longer
 *  version are blanked. */
export async function writeLiquidationTab(
  token: string, spreadsheetId: string, at: LiquidationTabState, rows: { values: unknown[] }[],
): Promise<void> {
  const blank = { values: Array.from({ length: 15 }, () => ({})) };
  const all = [...rows, ...Array.from({ length: Math.max(0, at.usedRows - rows.length) }, () => blank)];
  const grow = 6 + all.length - at.rowCount;
  await call("write", token, `${API}/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
    method: "POST",
    body: JSON.stringify({ requests: [
      ...(grow > 0 ? [{ appendDimension: { sheetId: at.sheetId, dimension: "ROWS", length: grow + 200 } }] : []),
      { updateCells: { start: { sheetId: at.sheetId, rowIndex: 6, columnIndex: 0 }, rows: all,
                       fields: "userEnteredValue,textFormatRuns,userEnteredFormat.textFormat.link" } },
      { autoResizeDimensions: { dimensions: { sheetId: at.sheetId, dimension: "ROWS", startIndex: 6, endIndex: 6 + all.length } } },
    ] }),
  });
}

export async function stampLiquidationTab(
  token: string, spreadsheetId: string, tab: string, header: (string | number)[][], hash: string,
): Promise<void> {
  await call("stamp", token, `${API}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`, {
    method: "POST",
    body: JSON.stringify({ valueInputOption: "RAW", data: [
      { range: `'${tab}'!A3:H4`, values: header }, { range: `'${tab}'!O4`, values: [[hash]] }] }),
  });
}
