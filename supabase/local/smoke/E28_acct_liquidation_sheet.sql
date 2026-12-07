-- acct — the LIQUIDATION REPORT tabs' rows (0304, D462).
--
-- Proved here: a reader is refused; without the workbook it says so; the job
-- gets the five cash accounts only, no void, money in before money out on one
-- day, with the document link stripped of `?usp=`.

begin;

insert into auth.users (id, email, raw_user_meta_data) values
  ('eeee0000-0000-0000-0000-00000000e304','liq-acc@talaliving.com','{"full_name":"Liq Acc"}'),
  ('eeee0000-0000-0000-0000-00000000f304','liq-read@talaliving.com','{"full_name":"Liq Reader"}');
insert into ops_core.user_authorities (user_id, authority) values
  ('eeee0000-0000-0000-0000-00000000e304','post_ledger');
insert into ops_core.user_modules (user_id, module, level) values
  ('eeee0000-0000-0000-0000-00000000e304','accounting','write'),
  ('eeee0000-0000-0000-0000-00000000f304','accounting','read');

insert into ops_acct.transactions (id, trx_no, trx_date, account_id, direction, amount_idr, type_code, description, source_ref, posted_by, status, void_reason, void_at)
select x.id::uuid, x.no, '2026-12-30', a.id, x.dir::ops_acct.direction_t, x.amt, 'SUPPLIERS', x.no, x.no,
       'eeee0000-0000-0000-0000-00000000e304', x.st::ops_acct.trx_status_t,
       case when x.st = 'VOID' then 'typed twice' end, case when x.st = 'VOID' then now() end
  from ops_acct.accounts a
  join (values ('77770000-0000-0000-0000-000000000341', 'trx-liq-1', 'OUT', 1000::numeric, 'POSTED', 'BCA 271'),
               ('77770000-0000-0000-0000-000000000342', 'trx-liq-2', 'IN',  5000::numeric, 'POSTED', 'BCA 271'),
               ('77770000-0000-0000-0000-000000000343', 'trx-liq-3', 'OUT', 1000::numeric, 'VOID',   'BCA 271'),
               ('77770000-0000-0000-0000-000000000344', 'trx-liq-4', 'OUT', 1000::numeric, 'POSTED', 'BCA 064')
       ) x(id, no, dir, amt, st, acct) on a.code = x.acct;

insert into ops_core.attachments (id, storage_path, web_view_link, filename, source, uploaded_by) values
  ('44440000-0000-0000-0000-000000000304','drive-304','https://drive.google.com/file/d/drive-304/view?usp=drivesdk','p.png','web','eeee0000-0000-0000-0000-00000000e304');
insert into ops_core.attachment_links (attachment_id, entity, entity_no, kind, linked_by) values
  ('44440000-0000-0000-0000-000000000304','transaction','trx-liq-1','transfer_proof','eeee0000-0000-0000-0000-00000000e304');

delete from ops_procure.sheet_sync_settings;
set local role authenticated;

set local request.jwt.claim.sub = 'eeee0000-0000-0000-0000-00000000f304';
do $$
declare r jsonb;
begin
  r := ops_acct.liquidation_sheet_rows();
  assert r->'error'->>'code' = 'forbidden', 'a reader is refused: ' || r::text;
end $$;

set local request.jwt.claim.sub = 'eeee0000-0000-0000-0000-00000000e304';
do $$
declare r jsonb;
begin
  r := ops_acct.liquidation_sheet_rows();
  assert r->'error'->>'code' = 'not_configured', 'no workbook yet: ' || r::text;
end $$;

reset role;
insert into ops_procure.sheet_sync_settings (spreadsheet_id, actor_id, approver_email)
values ('sheet-304', 'eeee0000-0000-0000-0000-00000000e304', 'liq-acc@talaliving.com');

set local request.jwt.claim.sub = '';
set local role service_role;
do $$
declare r jsonb; mine jsonb;
begin
  r := ops_acct.liquidation_sheet_rows();
  assert r->>'outcome' = 'ok' and r->'data'->>'spreadsheet_id' = 'sheet-304', 'the job reads: ' || r::text;
  select jsonb_agg(e order by ord) into mine
    from jsonb_array_elements(r->'data'->'rows') with ordinality as t(e, ord) where e->>'trx_no' like 'trx-liq-%';
  assert jsonb_array_length(mine) = 2, 'no void, no BCA 064: ' || mine::text;
  assert mine->0->>'trx_no' = 'trx-liq-2', 'money in first';
  assert mine->1->'links' = '["https://drive.google.com/file/d/drive-304/view"]', 'clean link: ' || mine::text;
end $$;

rollback;
