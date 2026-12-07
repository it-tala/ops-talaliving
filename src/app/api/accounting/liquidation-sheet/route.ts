import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { sheetsToken, liquidationState, writeLiquidationTab, stampLiquidationTab } from "@/lib/sheets";
import { serviceAccountEmail } from "@/lib/drive";
import { checkSyncKey } from "@/lib/sync-key";
import { LIQUIDATION_TABS, buildLiquidation, type LiquidationRow } from "@/services/accounting/liquidation-sheet";

/** `POST /api/accounting/liquidation-sheet` — the four LIQUIDATION REPORT tabs
 *  (0304, D462). Only the job calls it: `pg_cron`, every 15 minutes 08:00–17:00
 *  WIB → `ops_acct.kick_liquidation_sheet_sync()` → this, with `x-ops-sync-key`.
 *
 *  A tab's blocks are rewritten only when they changed (their hash is kept in
 *  hidden O4) or in the day's first run, which puts right what somebody typed
 *  over. `UPDATED` is stamped on every run: it says when the tab was last known
 *  to agree with the ledger, not when the ledger last moved.
 */

function envelope(status: number, body: { data?: unknown; error?: unknown; outcome: string }): Response {
  return Response.json(
    { ...body, meta: { request_id: "", service: "accounting", version: "1", outcome: body.outcome } }, { status });
}

function refuse(status: number, code: string, message: string): Response {
  return envelope(status, { error: { code, message, outcome: "refused", status }, outcome: "refused" });
}

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function POST(request: Request): Promise<Response> {
  const k = checkSyncKey(request.headers.get("x-ops-sync-key") ?? "");
  if (!k.ok) return refuse(k.status, k.code, k.message);
  let sb: SupabaseClient;
  try { sb = supabaseAdmin(); } catch (e) {
    return refuse(501, "service_role_not_set", String((e as Error).message));
  }

  // Before the read, so the stamp never claims more than was read.
  const wib = new Date(Date.now() + 7 * 3600 * 1000);
  const iso = wib.toISOString();
  const stamp = `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)} ${iso.slice(11, 16)} WIB`;
  const firstRun = wib.getUTCHours() === 8 && wib.getUTCMinutes() < 15;

  const { data, error } = await sb.schema("ops_acct").rpc("liquidation_sheet_rows");
  if (error) return refuse(500, "database_error", error.message);
  const res = data as { outcome: string; data?: { spreadsheet_id: string; rows: LiquidationRow[] };
                        error?: { code: string; message: string; status?: number } };
  if (res.outcome !== "ok" || !res.data) {
    return refuse(res.error?.status ?? 403, res.error?.code ?? "refused", res.error?.message ?? "Ditolak.");
  }
  const { spreadsheet_id, rows } = res.data;

  let token: string;
  let state: Awaited<ReturnType<typeof liquidationState>>;
  try {
    token = await sheetsToken();
    state = await liquidationState(token, spreadsheet_id, LIQUIDATION_TABS.map((t) => t.tab));
  } catch (e) {
    return refuse(502, "sheet_unreachable", `Sheet tidak bisa dibuka: ${String((e as Error).message)}. `
      + `Pastikan sheet di-share ke ${serviceAccountEmail()} sebagai Editor.`);
  }

  // One tab failing does not stop the others.
  const tabs: { tab: string; rows: number; written: boolean; error: string | null }[] = [];
  for (const { tab, accounts } of LIQUIDATION_TABS) {
    const at = state.get(tab);
    if (!at) { tabs.push({ tab, rows: 0, written: false, error: "Tab tidak ditemukan." }); continue; }
    const grid = buildLiquidation(rows, accounts);
    try {
      const hash = await sha256(JSON.stringify(grid.rows));
      const write = firstRun || hash !== at.hash;
      if (write) await writeLiquidationTab(token, spreadsheet_id, at, grid.rows);
      // The hash goes last: a write that failed is tried again next run.
      await stampLiquidationTab(token, spreadsheet_id, tab, [
        ["CURRENT BALANCE", "", "", grid.balance, "UPDATED", "", "", stamp],
        [`TOTAL FUNDS IN (${grid.fundsIn})`, "", "", grid.totalIn, `TOTAL OUT (${grid.paidOut} trx)`, "", "", grid.totalOut],
      ], hash);
      tabs.push({ tab, rows: grid.rows.length, written: write, error: null });
    } catch (e) {
      tabs.push({ tab, rows: grid.rows.length, written: false, error: String((e as Error).message) });
    }
  }
  if (tabs.some((t) => t.error)) {
    return envelope(502, { data: { synced_at: stamp, tabs }, outcome: "refused",
      error: { code: "sheet_unwritable", message: tabs.filter((t) => t.error).map((t) => `${t.tab}: ${t.error}`).join("; "),
               outcome: "refused", status: 502 } });
  }
  return envelope(200, { data: { synced_at: stamp, tabs }, outcome: "ok" });
}
