-- 0304_acct_liquidation_sheet_one_schedule.sql — every sheet on the ledger's schedule (D462).
--
-- The owner (2026-12-07): *samakan jadwalnya dengan ledger semua*. Three
-- things keep the office's workbooks current, on three schedules:
--
--   * `GL OPS 2026`            every 15 minutes 08:00–17:00 WIB (0303)
--   * `<MONTH> PR RECAP`       once, at 20:00 WIB (0296)
--   * four `LIQUIDATION REPORT` tabs   08:00, 13:00, 18:00, by a Claude task on
--     one office PC. It stopped whenever that PC was off or its permission
--     prompt went unanswered, and stamped UTC as WIB.
--
-- All three now run every 15 minutes 08:00–16:45 and once at 17:00 WIB. The
-- liquidation tabs take the ledger's road: pg_cron → kick → the app, which
-- holds the Google key (`/api/accounting/liquidation-sheet`).
--
-- `service_role` gains one function, `liquidation_sheet_rows()`. It only reads.
-- Like `ledger_sheet_rows()` it reads the tables, not `v_transaction`, so the
-- answer does not depend on whose RLS is in force.

create or replace function ops_acct.liquidation_sheet_rows()
returns jsonb language plpgsql security definer
set search_path = ops_acct, ops_core, pg_temp as $$
declare
  v_sheet text;
  v_rows  jsonb;
begin
  if current_setting('role', true) is distinct from 'service_role'
     and not ops_core.has_authority('post_ledger') then
    return ops_core.refused('accounting', 'liquidation_sheet', null, 'rows', 'forbidden',
      'Memperbarui sheet likuidasi butuh wewenang post_ledger.');
  end if;
  -- The tabs live in the PR recap workbook.
  select spreadsheet_id into v_sheet from ops_procure.sheet_sync_settings where id;
  if v_sheet is null then
    return ops_core.refused('accounting', 'liquidation_sheet', null, 'rows', 'not_configured',
      'Sheet likuidasi belum disiapkan: IT mengisi ops_procure.sheet_sync_settings.');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'trx_no',      t.trx_no,
           'trx_date',    t.trx_date,
           'account',     a.code,
           'direction',   t.direction,
           'amount',      t.amount_idr,
           'description', t.description,
           'type',        t.type_code,
           'vendor',      v.name,
           'project',     p.name || coalesce(' (' || p.code || ')', ''),
           'status',      t.status,
           'transfer_id', t.transfer_id,
           'pr_line_nos', coalesce(al.prs, '[]'),
           'po_nos',      coalesce(al.pos, '[]'),
           'links',       coalesce(d.links, '[]')
         ) order by t.trx_date, (t.direction = 'OUT'), t.trx_no), '[]')
    into v_rows
    from ops_acct.transactions t
    join ops_acct.accounts a on a.id = t.account_id
    left join ops_procure.vendors v on v.id = t.vendor_id
    left join ops_procure.projects p on p.id = t.project_id
    left join lateral (
      select jsonb_agg(distinct x.pr_line_no) filter (where x.pr_line_no is not null) as prs,
             jsonb_agg(distinct x.po_no) filter (where x.po_no is not null) as pos
        from ops_acct.payment_allocations x
       where x.trx_id = t.id and x.superseded_by is null) al on true
    left join lateral (
      select jsonb_agg(regexp_replace(
               coalesce(f.web_view_link, f.url,
                        'https://drive.google.com/file/d/' || coalesce(f.drive_file_id, f.storage_path) || '/view'),
               '\?usp=[a-z_]+$', '') order by k.linked_at, k.attachment_id) as links
        from ops_core.attachment_links k
        join ops_core.attachments f on f.id = k.attachment_id
       where k.entity = 'transaction' and k.entity_no = t.trx_no and k.unlinked_at is null) d on true
   where t.status <> 'VOID'
     and a.code in ('BCA 271', 'BNI 325', 'PETTY CASH', 'JENIUS', 'JENIUS CARDS');

  return ops_core.ok('accounting', 'liquidation_sheet', null, 'rows',
                     jsonb_build_object('spreadsheet_id', v_sheet, 'rows', v_rows));
end $$;

revoke execute on function ops_acct.liquidation_sheet_rows() from public;
grant  execute on function ops_acct.liquidation_sheet_rows() to authenticated, service_role;

create or replace function ops_acct.kick_liquidation_sheet_sync()
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_url text;
  v_key text;
begin
  if auth.uid() is not null and not ops_core.has_authority('post_ledger') then
    return;
  end if;
  if to_regclass('vault.decrypted_secrets') is null or to_regnamespace('net') is null then
    return;
  end if;
  execute $q$select max(decrypted_secret) filter (where name = 'ops_app_url'),
                    max(decrypted_secret) filter (where name = 'ops_sheet_sync_key')
               from vault.decrypted_secrets$q$ into v_url, v_key;
  if v_url is null or v_key is null then
    return;
  end if;
  execute $q$select net.http_post(url := $1, body := '{"trigger":"cron"}'::jsonb,
                                  headers := jsonb_build_object('content-type', 'application/json',
                                                                'x-ops-sync-key', $2),
                                  timeout_milliseconds := 120000)$q$
    using rtrim(v_url, '/') || '/api/accounting/liquidation-sheet', v_key;
end $$;

revoke execute on function ops_acct.kick_liquidation_sheet_sync() from public;
grant  execute on function ops_acct.kick_liquidation_sheet_sync() to authenticated;

-- UTC. Scheduling an existing name replaces that job, so the 20:00 PR run goes.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('ops-pr-sheet-sync', '*/15 1-9 * * *', 'select ops_procure.kick_sheet_sync()');
    perform cron.schedule('ops-pr-sheet-sync-1700', '0 10 * * *', 'select ops_procure.kick_sheet_sync()');
    perform cron.schedule('ops-liquidation-sheet-sync', '*/15 1-9 * * *',
                          'select ops_acct.kick_liquidation_sheet_sync()');
    perform cron.schedule('ops-liquidation-sheet-sync-1700', '0 10 * * *',
                          'select ops_acct.kick_liquidation_sheet_sync()');
  end if;
end $$;
