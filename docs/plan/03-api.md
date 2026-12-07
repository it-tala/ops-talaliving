# 03 — Backend API structure

> **Phase note.** The HTTP endpoints are Phase 2. **The contract in this
> document is Phase 1** — the demo layer in `src/demo/api/` implements these
> exact function signatures, this envelope, these outcome codes and these
> status codes, so screens are written once. When Phase 2 arrives, the demo
> module is replaced by `fetch` and no screen changes.

Eight services — five from D5, plus `hr` (D136), `production` (D148) and `inventory` (D153). Each is independently
addressable, independently documented, and could be moved to its own host by
changing one environment variable (ADR-001). None of them imports another.

```
/api/v1/identity/…        core.*      who you are, what you may do
/api/v1/procurement/…     procure.*   vendors, items, PR, rounds, PO, receiving
/api/v1/accounting/…      acct.*      accounts, ledger, allocations, review
/api/v1/documents/…       core files  upload, link, fetch evidence
/api/v1/events/…          core.outbox subscribe, replay — the third-party seam
/api/v1/hr/…              hr.*        people, attendance, overtime, payroll
/api/v1/production/…      prod.*      work orders, stages, progress, deadlines
/api/v1/inventory/…       inv.*       timber: logs, boards, kubikasi, cost per m³
/api/v1/delivery/…        dlv.*       consignments, site visits, snags, handover
/api/v1/assistant/…       asst.*      John Lau: tool catalogue, turns, drafts
```

## Service contract — the same for all eight

### Envelope

```jsonc
// success
{ "data": …, "meta": { "request_id": "req_…", "service": "procurement", "version": "1" } }

// list
{ "data": [ … ], "meta": { …, "page": { "limit": 50, "cursor": "…", "has_more": true } } }

// failure
{ "error": { "code": "line_already_approved", "message": "…",
             "outcome": "refused", "detail": { … } },
  "meta": { "request_id": "req_…", "service": "procurement", "version": "1" } }
```

`outcome` is one of `ok` · `refused` · `duplicate` · `noop`, and it is
**always** present on a failure. This is A7 made mechanical: §2.2 records a
run of incidents on 2026-08-28 where a refused button reported success, a
stuck claim made a row unbookable, and a sweep discarded documents with no
message. The rule that came out of it was an explicit `_outcome`; here it is
part of the envelope, so it cannot be forgotten.

### Status codes

| Code | Meaning | Client behaviour |
|---|---|---|
| 200 / 201 | done | show the result |
| 400 | malformed | developer error, show raw |
| 401 | not signed in | to `/masuk` |
| 403 | **refused** — signed in, not permitted, decision belongs to someone else | toast naming the role that may do it. The action is logged and not applied |
| 409 | **duplicate / conflict** — already decided, already posted, slot taken | toast "already recorded — nothing changed". **Never release the idempotency claim on 409** |
| 422 | validation | field-level errors in `detail`. Release the claim |
| 429 / 5xx | try again | release the claim, offer retry |

The claim rules (release on 422 and 5xx, hold on 409) are carried over from
`john-lau` unchanged — they are what makes a retried button safe.

### Idempotency

Every mutating request takes `Idempotency-Key`. The service stores
`(service, endpoint, key)` with the response. A repeat returns the first
response with `outcome: "duplicate"` and changes nothing.

The UI generates the key when the form is opened, not when it is submitted —
so a double tap on a slow phone connection is one decision, not two. This is
`card_clicks` dedupe (§3.8, three real twin-card incidents) in API form.

### Auth

`Authorization: Bearer <supabase access token>`, or the session cookie for
same-origin calls from the app. The service opens Postgres **as that user**;
RLS decides (ADR-002). There is no API key that bypasses a permission check.

### Every mutation writes

1. the business rows, in one Postgres transaction
2. one `core.audit_log` row: actor, entity, action, before, after, outcome
3. one `core.outbox` row for the domain event

All three or none. Never a business row without its audit row.

---

## `identity`

| Method | Path | Notes |
|---|---|---|
| GET | `/me` | user, **module grants**, **authorities**, resolved permission list. The frontend `can()` is the union of these (D23, D24) |
| GET | `/users` | `it.read`. Each row carries the account's life from GoTrue — `status` (`active` · `pending` = never signed in · `inactive`), `invited_at`, `last_sign_in_at`, `sign_in_blocked` — derived on read (`v_user_access`, 0183) |
| POST | `/users` | invite (D325). **`POST /api/identity/users {action: "invite", email, full_name}`** — the one server route here: `ops_core.invite_user` decides **as the caller** (`it.manage_users`; 422 `email_invalid` / `name_required`; 409 `already_registered` with `user_id` and `is_active`), then GoTrue sends the invitation with the service key, landing on `/set-password`. `provision_user` makes the profile, holding nothing (D24). 501 `auth_admin_not_configured` without `SUPABASE_SERVICE_ROLE_KEY`, asked before anything is recorded |
| PATCH | `/users/{id}` | `{full_name}` — `ops_core.update_user`, from the browser. `it.manage_users`; tidies whitespace; 422 on blank or >120; `noop` when unchanged; the trail keeps the old name |
| POST | `/users` (password) | **the default way to add a person (D329)**. **`POST /api/identity/users {action: "create", email, full_name}`** — `ops_core.create_user` decides as the caller, with `invite_user`'s rules (`new_account_problem`: `it.manage_users`, 422 `email_invalid`/`name_required`, 409 `already_registered`) and the trail action `create`; then GoTrue `admin.createUser({email_confirm: true, password})`. **Nothing is mailed.** The answer (`UserPasswordIssued`, `cache-control: no-store`) carries the generated password — two groups of five, no `0/O/1/l/I` — shown once; it never reaches the database. The email is a username: `nama.bagian@talaliving.local` for people with no mailbox. 501 without the service key |
| POST | `/users/{id}/password` | **`POST /api/identity/users {action: "reset_password", user_id}`** (D329). `ops_core.request_user_password`: `it.manage_users`, **403 `self_service_refused` for your own account**, 403 `user_inactive`; trail `password.reset` with the actor and no password. Then GoTrue `updateUserById({password})`, the new one returned once |
| POST | `/users/{id}/active` | **`POST /api/identity/users {action: "set_active", user_id, active, reason?}`**. `ops_core.set_user_active` first, as the caller: `it.manage_users`, **403 `self_service_refused` for your own account**, `noop` when already so. An inactive account holds no permission and no authority (`has_permission`/`has_authority` read `is_active`), grants kept. Then GoTrue's ban (`876000h` / `none`); the answer's `sign_in` says `blocked` · `allowed` · `not_configured` · `failed`. Re-sending on a `noop` applies a ban that was missed |
| POST | `/users/{id}/link` | **`POST /api/identity/users {action: "link", user_id}`**. `ops_core.request_user_link` picks the kind — `invite` again for an unconfirmed address (service key), `recovery` otherwise (anon, implicit flow). 403 `user_inactive` for a switched-off account; 403 `no_mailbox` for a `.local` username (0185) |
| PUT | `/users/{id}/modules` | grant or revoke a module and its level. **`it` at `admin`**; append-only history in audit. In Phase 1 this had no guard at all until M35 — anybody acting could grant themselves anything |
| PUT | `/users/{id}/authorities` | grant or revoke `approve_goods` · `approve_funds` · `approve_overtime` · `post_ledger` · `resolve_inbox`. **Separate from modules, deliberately** (D24). **`it` at `admin`** |
| GET | `/modules`, `/authorities` | the catalogs, read from the database |
| GET | `/notifications?limit=` | **The reader's bell (0215, D374).** `my_notifications(p_limit)` — the caller's own, newest first, max 100; no parameter can name anybody else. Plain rows, not an envelope: reading a bell is not a decision and an envelope writes an audit row per poll. Rows carry `kind` (`task.assigned` · `task.delivered`), `title` (Indonesian fallback), `data` (what the bell needs to say it in either language), `link` (an app path), `entity_no` |
| GET | `/notifications/unread` | `unread_notifications()` — an integer, polled every minute and on focus. The client calls it `countUnreadNotifications`: any other verb would be read by `api-cache.ts` as a write and empty the whole cache each poll (F223) |
| POST | `/notifications/read` | `mark_notifications_read(p_ids bigint[] \| null)` — some or all of the caller's own; answers how many changed. Somebody else's id changes nothing (the predicate is the check). Rows are **written only by the `ops_hr.tasks` trigger** — no seam writes a notification |

### Settings

| Method | Path | Notes |
|---|---|---|
| GET | `/settings` | every setting, each carrying its **reach** — `display`, `forward`, or `retroactive` — plus what it would move and where it is really changed (D214). `settings` at `read` |
| PUT | `/settings/{key}` | **403 `setting_locked`** for anything retroactive, with the reason about the data rather than about permissions (D215) — refused at the API, because a disabled input is a suggestion. 422 on a value of the wrong kind or outside the choices; `noop` when the value is unchanged. The audit row carries **before and after**, always: a settings change is the kind of thing nobody remembers making and everybody notices the effect of. `settings` at `write` |

### The two trails

| Method | Path | Notes |
|---|---|---|
**Who may open any of this: IT and leadership, and nobody else** (owner,
Q22 → D190). The verb the owner used is the one enforced — *baca*. Leadership
holds `it: read` and can open both trails; every write below needs more than
that. There is no `is_leadership` field: deriving leadership from
`approve_goods` or `approve_funds` would hand a week-long stand-in the right to
read everyone's activity log, which is the fusion D24 exists to prevent.

Levels are checked with `requireLevel`, not `requireModule` — the older guard
asked only whether a door was open, which would have let a read grant call the
purge (D191). Its refusal names the level held as well as the level needed.

| GET | `/audit` | the change trail. Filters: actor, entity, action, `outcome` (`ok` · `refused` · `duplicate` · `noop`), date range. **`it` at `read`.** **Refusals are listed beside successes**, not hidden — a trail of only what worked is missing the half people argue about. **No delete route exists at any level** |
| GET | `/activity` | the read trail, detail. Last `DETAIL_DAYS` (30) only; older days answer from `/activity/daily`, and the endpoint says which it is answering from rather than returning an empty list. **`it` at `read`** — and *only* that: the owner named two groups, and a person reading their own log is neither (D190) |
| GET | `/activity/daily` | the recap, last `RECAP_MONTHS` (6). One row per person per day: events, modules touched, changes and refusals taken from the audit trail, first and last activity, a one-line headline. **`it` at `read`** |
| GET | `/activity/retention` | the two edges as dates, the days holding detail, the days holding a recap, and **the days that have detail but no recap yet** — the number both buttons below depend on. **`it` at `read`** |
| POST | `/activity/roll-up` | **`it` at `write`.** `{day}` → writes the recap for that day. Idempotent: a second call is `duplicate`, not a second row. This is a nightly job in Phase 2; the button exists so the rule is visible rather than magic |
| POST | `/activity/purge` | **`it` at `admin`** — the only deleting endpoint in the API sits at the top level of the only module that has one. `{before}` → deletes detail rows older than the retention edge. **422 `blocked_days`** naming every day in the range that has no recap yet — it refuses the whole call rather than purging around them (D189) |

`POST /activity/roll-up` is a **precondition** of the purge, not a convenience:
purging first would destroy the day and leave the system answering *0
aktivitas* about it forever.

**Note on `src/lib/roles.ts`.** Today the catalog lives in code, which the
existing README defends well: a fresh database can be bootstrapped without
anyone guessing what roles should exist. We keep that — the file stays the
**seed source**, generated into `0002_core_identity.sql`. The database is what
gets *enforced*; the file is what gets *reviewed*. One direction, no drift.

## `procurement`

Reference data:

| Method | Path | Notes |
|---|---|---|
| GET | `/vendors` | `?q=` type-ahead, `?curated=` |
| POST | `/vendors` | a new vendor is always accepted, born `is_curated=false` |
| PUT | `/vendors/{id}/curate` | promote, merge (absorbed spelling → `aka`) |
| GET | `/items` | `?q=`, returns `standard_price ?? last_price` as a *hint* |
| POST | `/items` | born uncurated |
| GET | `/uom`, `/categories`, `/projects` | closed lists, from the database |

PR chain:

| Method | Path | Notes |
|---|---|---|
| POST | `/pr` | create draft; `doc_no` minted by Postgres |
| GET | `/pr` | `?status=&requester=&project=&from=&to=` |
| GET | `/pr/{doc_no}` | document + lines + coverage + status, one call |
| PUT | `/pr/{doc_no}/lines` | edit while DRAFT; after submit → supersede |
| POST | `/pr/{doc_no}/submit` | DRAFT → SUBMITTED, lines get `-LNN` |
| POST | `/pr/{doc_no}/reopen` | only while no gate has decided |
| PUT | `/pr/lines/{line_no}` | edit an item **while nobody has approved it** (D66). `item_total` may be sent explicitly: the amount is quantity × price only when the line has both, so a service line keeps the figure somebody typed instead of being recomputed to zero (D75) — not merely while the document is a draft. **409** once approved, once money has been allocated, or once removed. The previous values go into the audit row |
| POST | `/pr/lines/{line_no}/note` | `{instructions?, remark?}` — leadership's optional words, on a line decided or not (D64). Append-only; **422** when both are empty |
| POST | `/documents/links` | `{url, title?}` — filing an address as evidence (D125). **422** on anything that is not http(s). A link is supporting, never primary: a shop page does not say money moved. A Drive link to a file already filed answers that file's `attachment_id` with `reused: true` (`0275`): one attachment per Drive file, which `attach_file`, `file_evidence` and `file_receiving` keep the same way |
| POST | `/pr/approval-requests` | `{line_nos[], to?, notes?}` — `notes` carries what the room said about each item, per line (D127); it reaches the approver as context and prefills their instruction field, never as a recorded instruction of its own — ask the approver in chat (D69), as **one batch** (D70). Anyone in procurement may ask. Skips lines already decided or already asked; **409 when that leaves nothing**. Returns the batch with its three totals. Emits one `procurement.approval.requested` carrying the list — a worker turns that into a single chat card |
| GET | `/pr/approval-batches` | `?for_email=&pending=1` — the lists waiting on one person, each with `requested_total`, `approved_total`, `to_pay_total` |
| POST | `/pr/approval-batches/{token}/approve-rest` | yes to everything still open in the batch, at the amounts asked. Same identity rule: **403 unless the answerer is the addressee**, 409 when nothing is left open |
| POST | `/pr/approval-requests/{token}/answer` | the answer coming back from chat. **The identity is taken from the platform's signed request, never from the body or the session** — that is the whole reason the round trip exists. **403 when the answerer is not the addressee**, 409 when already answered. Writes the approval with `channel: chat` and the approver's own name |
| POST | `/pr/lines/{line_no}/approve` | `{approved: true\|false, approved_qty?, approved_amount?, instructions?, remark?}` — a **checkbox**, not a vocabulary (D28). The quantity may be cut as well as the amount, and cutting the quantity recomputes the amount at the unit price (D65). `step` ∈ `GOODS` · `FUNDS`; there is no IT step (D20). The approved figures are **not capped at what was requested** (D76): a price can move between the request and the meeting, and the gap is reported rather than refused. Answers any chat card still open on the line. **403 without the matching authority** — `approve_goods` is the CEO's alone (D19). Each toggle writes an append-only row carrying timestamp, name, email and channel |
| GET | `/pr/queue` | the standing approval queue: every submitted line not approved and not removed (D21). Nothing ages out |
| POST | `/pr/lines/{line_no}/remove` | no longer needed (D29). Soft — the row stays with who and when. **409 once any money has been allocated to the line**: that is a return or a credit, not a removal |
| GET | `/pr/lines/{line_no}/history` | approvals, revisions, allocations, receipts — the full trail |
| GET | `/pr/lines/{line_no}/for-posting` | the seam accounting calls before writing a payment against a line (ADR-004): description, approved amount, vendor, project, already-covered, removed. Never a table read across services |
| POST | `/pr/lines/{line_no}/variance` | explain why paid ≠ approved. `{reason, note?}`, reason from a closed list of seven (D55). **409 when there is nothing to explain** — inside the Rp 1.000 tolerance, or nothing paid. **422 when `reason = other` without a note.** Append-only: a different explanation is a new row. An underpayment explained as anything but `partial_payment` also writes the `line_settlements` row that closes the line (D56) |
| GET | `/pr/variances` | every line where paid ≠ approved by more than the tolerance, open or finished, worst first. Not filtered to open lines — a difference does not stop being one because the line closed |

Rounds:

| Method | Path | Notes |
|---|---|---|
| POST | `/rounds/sync` | roll every approved-and-still-owed line into the single OPEN round. Idempotent; safe to call on every page load |
| GET | `/rounds/{round_no}` | requested, balances, TO TRANSFER, funded-by |
| POST | `/rounds/{round_no}/approve` | `procurement.approve_funds`. Freezes the numbers |
| POST | `/rounds/{round_no}/transfer` | records **one instalment** — amount + transaction + **the proof** (D82); a round takes as many as it needs and reports what is still short. **409 when the same `trx_no` is counted twice** against one round. `post_ledger`, not `approve_funds` (D78) — the funds decision was approving the round. **422 without `proof_attachment_id`** (D80): a round is funded when there is proof it was funded. **Does not make any line PAID** (A10) |
| POST | `/rounds/{round_no}/close` | the step everyone forgets. Response lists what is still owed and is being released |

PO and receiving:

| Method | Path | Notes |
|---|---|---|
| POST | `/po` | `{vendor_id, lines[{description, qty, uom, unit_price}], dp_percent?, note?, issue?}`. **Issued by default** and born DRAFT only when `issue: false` (D100) — a PO nobody sent is a document, not an obligation. **422** without a vendor, without lines, or with a line carrying no unit price; a `dp_percent` writes the DP and FINAL terms |
| GET | `/po/{po_no}` | two axes, exposure, schedule with each term's state, what may be paid now, amendments, payments and documents — one call, because a screen that needs three renders in three stages |
| POST | `/po/{po_no}/approval-requests` | asks leadership to confirm the order. **409** unless it is a draft nobody has confirmed. Emits `procurement.po.approval_requested` — the seam, not a second write path |
| POST | `/po/{po_no}/resend` | records that the vendor has been given the current revision. **409** when they already have it |
| POST | `/po/{po_no}/approve` | `{approved, note?}`, `approve_goods` only. **422** to decline without a sentence — somebody has to tell the supplier something |
| PUT | `/po/{po_no}/expected-delivery` | `{expected_delivery, reason?}`. **422** without a reason once the order is issued and a date was already agreed (D134) |
| POST | `/po/{po_no}/issue` | DRAFT → ISSUED, its own act with its own audit row. **409** if it is not a draft, **422** if it has no lines. Before it nothing is owed; after it the deposit is payable (D99) |
| POST | `/po/{po_no}/amend` | `{line_no, qty?, unit_price?, description?, reason}` — the only way an issued obligation moves (D129). Supersession, never an edit: the old line stays and points at the new one, receipts follow the live line, and **422 without a reason**. **409** on a closed order. Amending a **confirmed draft** clears the confirmation; amending an **issued** order bumps `revision` and never asks leadership again (D135) |
| GET | `/vendors/{vendor_id}/journey` | one supplier's whole story: contract value, paid, outstanding, value received (capped at ordered — D98), *billable now* (D99), the vendor credit, and every order with its lines, receipts and evidence |
| GET | `/vendors/journeys` | every supplier we have issued an order to, most billable first. The tracker's list and its obligations strip (D102) |
| POST | `/po/{po_no}/close` | **422** listing what is unfinished — unpaid balance, goods not arrived, nothing filed — unless `settle_reason` is given, which goes on the audit row (D130). **409** on an order that is already closed or was never issued |
| POST | `/receipts` | `{line_no | po_line_no, qty, condition, qc_by?, documents[{attachment_id, kind}], note?}`. **422 without the photograph** — it is the one thing whoever is standing there can always produce. With the signed tanda terima it is `CONFIRMED`; without it, `REPORTED` (D131). A problem condition returns `outcome: ok` plus a `notified` flag and leaves the line open (A18) |
| POST | `/receipts/{receipt_no}/confirm` | `{delivery_note_attachment_id, qc_by?, qty_received?, condition?}` — procurement completing a reported arrival. **Only a confirmed receipt counts as value received.** `qty_received` / `condition` are the daylight count, written in the same statement as the signature so the rack gets the corrected quantity (`0205`, D363); omitted, the reported figure stands; **422** `bad_qty` on ≤ 0, **409** `already_confirmed`. The audit row carries before/after `{qty, condition, status}` (live) and `hours_after_arrival` (demo) |
| GET | `/receipts/reported` | arrivals waiting for their tanda terima, oldest first — the morning queue |
| GET | `/receiving-inbox?status=PENDING` | the RECEIVING REPORT space from Google Chat (0203, D358): one row per message (`rr-…`), its photos, sender and the AI reading. Filed by the `pg_cron` bridge through `file_receiving` |
| GET | `/receiving-inbox/{rr_no}/candidates?q=` | OUT transactions near the arrival date (vendor the AI read first) and issued POs with what is still owed per line. `q` searches every date |
| POST | `/receiving-inbox/{rr_no}/match-transaction` | `{trx_no, photos[], reports[]?, notas[]?, lines[{kind: material, item_code, qty, location?, unit_cost?} \| {kind: asset, name, category_code, count?, unit_cost?, brand?, location?, holder?}]?, note?}` — a photo **or** a nota is required (D363) — photos become the ledger row's *Receiving Item*, sheets its *Receiving Report*; materials onto the rack (`receipt`, ref `rr-…`), assets into the register. **422** `not_a_purchase`, `photo_required`, `file_not_on_report`, `item_not_stocked`; **409** `already_resolved` |
| POST | `/receiving-inbox/{rr_no}/match-po` | `{po_no, lines[{po_line_id, qty, condition?}], photos[], notes[]?, reports[]?, notas[]?, qc_by?, note?}` — notas filed on the order (D363) — a receipt per line, CONFIRMED with the tanda terima (`notes`). All or none. **409** `order_not_open` |
| POST | `/receiving-inbox/{rr_no}/dismiss` | `{reason}` — not an arrival. **422** without a reason |
| POST | `/api/procurement/receiving/archive` | `{rr_no}` — a MATCHED message's used photos copied into PROCUREMENT / ops-talaliving / RECEIVING REPORT / <YYYY-MM> / <YYYY-MM-DD> (the day it was sent) and every record's link moved to the copy (0204, D360). Answers `{archived[], failed[]}`; repeating copies only what is left. **409** `not_matched` |
| POST | `/po/{po_no}/request-payment` | `{amount?, note?}` — one request line against the order, submitted to the meeting; amount defaults to billable now less what is already asked for. **409** `nothing_billable`, **422** `over_billable`. Paying that line pays the order (`allocate_payment`, 0203) |

### Projects — master data

| Method | Path | Notes |
|---|---|---|
| GET | `/projects` | newest code first |
| GET | `/projects/{code}` | |
| GET | `/pr/lines?source_wo_no=` | every request line raised from one work order's BOM — the actual side of *proyeksi vs aktual* (D151) |
| POST | `/api/procurement/sheet-sync` | **the PR recap sheet into the PR module** (`0296`, D454). A Next route, not PostgREST: the sheet is read with the Google service account. Two callers: the daily job (`pg_cron` → `ops_procure.kick_sheet_sync()`, header `x-ops-sync-key` = `OPS_SHEET_SYNC_KEY`; the seam runs as `service_role` and writes as `sheet_sync_settings.actor_id`) and a person's *Sinkron sheet* button (their session, `procurement.update`). Reads this month's `<BULAN> PR RECAP` tab only (`0299`, D457: the sheet wins — a differing line is brought to its row, before → after in the audit; a row with no amount yet is a Rp 0 line), columns found by header text; calls `ops_procure.sync_pr_sheet(p_tab, p_rows, p_trigger)` per tab; writes `LINE ID` into empty cells and `TRX ID` where ops already allocates the line. Answers `{trigger, tabs[{tab, counts{read, created, approved, matched, unmatched, skipped, unknown_line, updated}, written, rows}]}`. **409** `not_configured`, **502** `sheet_unreachable` (names the service account to share with), **404** `no_recap_tab`, **401** `bad_sync_key` |
| POST | `/api/accounting/liquidation-sheet` | **the four `LIQUIDATION REPORT` tabs of the PR recap workbook** (`0304`, D462). Job only: every 15 minutes 08:00–17:00 WIB, `pg_cron` → `ops_acct.kick_liquidation_sheet_sync()`, header `x-ops-sync-key`. Rewrites a tab's blocks when their hash (hidden O4) changed, and in the 08:00 run; stamps `UPDATED` every run. **502** names the tab that failed; the others are still written |
| POST | `/api/accounting/ledger-sheet` | **the ops ledger into the `GL OPS 2026` tab** (`0297`, D455). A Next route, not PostgREST: the workbook is written with the Google service account. Two callers (`0302`, D460): the job every 15 minutes 08:00–17:00 WIB (`0303`, D461; `pg_cron` → `ops_acct.kick_ledger_sheet_sync()`, header `x-ops-sync-key` = `OPS_SHEET_SYNC_KEY`, as `service_role`; leaves the tab alone and records nothing when `ledger_sheet_rows()`'s `hash` equals `last_hash` and `last_ok_at` is under a day old) and a person's *Perbarui sheet* button (their session, `post_ledger`, always writes). Clears the tab and writes it whole (makes it and lays its look the first time), then `record_ledger_sheet_run`. Answers `{tab, spreadsheet_url, rows, created, synced_at, trigger, skipped}`. **409** `not_configured` / `disabled`, **502** `sheet_unwritable` (names the service account to share with), **403** `forbidden`, **401** `bad_sync_key`, **501** `sync_key_not_set` / `service_role_not_set` |
| GET | `/projects/{code}/lines` | what the client ordered, line by line |
| POST | `/projects/{code}/lines` | add or change a line: `{product_code?, description, qty, uom, unit_price?}`. The product code is **not** validated against the catalogue — an order is typed the day it is signed, often before anybody has drawn the thing (A6, D150) |
| DELETE | `/projects/{code}/lines/{id}` | |
| POST | `/projects` | create or update: `{code, name, client_name?, location?, pic?, started_on?, target_date?, contract_value?, is_active?}`. The **code is never edited** — request lines, work orders and ledger rows all reference it as text at the seam (D149). 422 when the target date is before the start |
| POST | `/projects/{code}/status` | `{status, reason?, reason_code?}` — `set_project_status` (0111, 0219). Any status may follow any other and every move is logged, **except closing**: `LOST` only from INQUIRY or QUOTATION_SENT (**422 `lost_after_deal`**), `CANCELLED` only after the deal (**422 `cancel_before_deal`**), and both need a `reason_code` — `PRICE` · `TIMELINE` · `DESIGN` · `COMPETITOR` · `CLIENT POSTPONED` · `NO RESPONSE` · `OTHER` (D377; **422 `reason_code_required`** / `unknown_reason_code`) — **and** a sentence (**422 `reason_required`**). Project **or marketing** `update` (D375) |
| POST | `/projects/{code}/sales` | `{sales_pic, source_note, expected_value, expected_close_on}` — `set_project_sales` (0219): who sells it (an active account), where the lead came from (free text, D376), what it may be worth and when it may close. Its own seam, so saving the project's facts never blanks it. 422 `negative_value`, `sales_pic_unknown`. Project or marketing `update` |
| GET | `/sales-people` | `sales_people()` — active accounts with project or marketing write access; empty for anybody who may not read sales |

**Who sells (0219, D375).** Every sales seam — clients, the contact log,
quotations, a project's facts and status, its sale — asks
`ops_procure.may_sell(level)`: project **or** marketing access. Quotations,
their lines, the contact log and clients are readable with `marketing.read`.
Order lines stay `project.update`; cost and margin on a quotation stay with
`project.update` (0133). `v_project` adds `sales_pic_name`, `source_note`,
`expected_value`, `expected_close_on`, `days_in_status`, `current_quote_*` and,
while LOST or CANCELLED, `closing_reason_code`, `closing_reason`, `closed_at`.

### Projects — design (P4, 0222)

The drafters' order (D379): a project's **collections** (a unit type, a
catalogue, a floor), their **rooms**, and the **design items** in them.
Service `design` in the app, stamped `procurement`. Read and write with
`ops_procure.may_design(level)` = whoever sells (`may_sell`, D375) **or**
`production.*` (the drafters).

| Method | Path | Notes |
|---|---|---|
| GET | `/projects/{code}/design` | `getProjectDesign` — `v_design_collection` (rooms, items not dropped, approved), `v_design_room`, `v_design_item`, in three reads |
| GET | `/design/items/{item_no}` | `v_design_item`: the item, its room/collection/project/client, file counts (`design_files` ours, `client_files` the client's), the latest approval, and `status` — `DROPPED` · `APPROVED` · `DRAWN` (a render, layout, moodboard or drawing is filed against it) · `CONCEPT`. Read, never typed (A3) |
| GET | `/design/items/{item_no}/approvals` | `v_design_approval`, newest first — append-only; a withdrawal is a row, not an edit |
| POST | `/projects/{code}/design/collections` | `{code, name, note?}` — `save_design_collection`. Code `^[A-Z0-9]{1,6}$`, fixed once (it is inside every item number); same code again corrects the name/note. 422 `bad_code`, `name_required` |
| POST | `/projects/{code}/design/rooms` | `{collection_code, code, name, sort?}` — `save_design_room`. Same code rules. **No screen calls it since D419**: every collection has one room, `00`, made with it (`collection_room`) and renamed with it |
| POST | `/projects/{code}/design/items` | `{collection_code, room_code?, client_item_code?, name, qty, origin, length_mm?, width_mm?, height_mm?, note?, item_no?}` — `save_design_item`. With no room (D419) the item goes in the collection's room and is numbered `<project>-<collection>-NN`; an explicit room keeps the old `<project>-<collection>-<room>-NN`. With `item_no` it corrects that item, `client_item_code` included. `origin` `tala` · `client` · `adapted`. 422 `name_required`, `qty_required`, `bad_size`, `unknown_origin`, **`client_code_required`** (a client's item needs the client's code), `bad_client_code`; 409 **`client_code_taken`** (another item in the project has it, any case) |
| DELETE | `/design/items/{item_no}` | `remove_design_item` (0262): an item typed by mistake. **409 `item_in_use`** naming what it carries (file, approval, quotation, order line, factory price, meeting point, Studio Desain box, task) — drop it instead |
| POST | `/design/items/{item_no}/drop` | `{dropped, reason?}` — `set_design_item_dropped`: out of the design with a sentence (**422 `reason_required`**), or back in |
| POST | `/design/items/{item_no}/approvals` | `{decision, decided_on, channel, client_person, attachment_id?, evidence_attachment_id?, note?}` — `record_design_approval`. **Not required** (D378): the screen warns while none is recorded. `decision` `approved` · `withdrawn`; `channel` `whatsapp` · `meeting` · `email` · `signed` · `other`; the approved file and the proof must be the item's own files (**422 `file_not_on_item`**). 422 `bad_date` (future), `client_person_required`, `unknown_channel`, `unknown_decision` |

**Files** go through `documents.upload` with `entity: design_item` (render,
moodboard, layout, client drawing/reference, working and finished drawing,
**Client Approval**) or `design_collection` (render, moodboard, layout, client
drawing/reference), and are filed in DRAFTING under
`<client>/<project>/KOLEKSI <code> <name>/<room>/<item_no> <name>` or
`…/KOLEKSI <code> <name>/00 KOLEKSI` (tokens `{COLLECTION}` `{ROOM}` `{ITEM}`,
0222). A collection's `entity_no` is `<project code>-<collection code>`.

### Projects — timeline and the pipeline's numbers (P7, 0229)

| Method | Path | Notes |
|---|---|---|
| GET | `/projects/{code}/timeline` | `v_project_timeline`, newest first: `day`, `at`, `kind` (`status` · `contact` · `meeting` · `point_closed` · `quote_sent` · `quote_accepted` · `quote_rejected` · `file` · `design_item` · `design_dropped` · `approval` · `drawing_released` · `job_order` · `delivery` · `delivery_received` · `installation` · `handover`), `title`, `detail`, `ref` (a public code), `actor_name`. `security_invoker`: each reader sees what their access reads |
| GET | `/pipeline/outcomes` | `v_project_outcome` (sellers): `outcome` won/lost/open, `opened_on`, `deal_on` (logged, else the day it reached its current status), `days_to_deal` (logged only), `days_in_status`, `value` (accepted offer › offer in play › estimate › contract; D164: never profit), `sales_pic_name`, `source_note`, `closing_reason_code` |

### Projects — quotation ↔ design (P5, 0225)

| Method | Path | Notes |
|---|---|---|
| POST | `/quotations/{no}/lines/from-design` | `{item_nos}` — `add_quotation_lines_from_design`: one line per design item, named and sized from it (`Sofa — 2100 × 900 × 780 mm`), its qty, and its product where it is one; items already on the quotation are skipped. Every item checked before one line is written. Draft only (409 `not_draft`). 422 `no_items`, `item_unknown`, `item_other_project`, `item_dropped` |
| POST | `/quotations/{no}/lines/{id}/design` | `{item_no, design_file_id?}` — `set_quotation_line_design`: the item a draft line offers and the drawing its price rests on (null: the item's latest); `item_no` null unlinks. 422 `file_not_on_item`, `file_without_item`, `item_*` as above |
| GET | `/design/items/{item_no}/quotation-lines` | `v_quotation_line` where `design_item_no` — every offer of the item |

`v_quotation_line` appends `design_item_no`, `design_item_name`,
`collection_code`/`_name`, `room_code`/`_name`/`_sort`, `line_design_file_id`
(the pinned drawing), `design_file_id`/`design_file_name` (effective: pinned or
latest while a draft, **frozen at send**), `latest_design_file_id` and
`design_changed`. `send_quotation` freezes the drawing; `revise_quotation`
carries item and pin; `decide_quotation` (accepted) gives the order line
`design_item_id` and the frozen `design_file_id`. `v_design_item` adds
statuses `QUOTED` and `ORDERED` and columns `quote_no`, `quote_status`,
`quoted_unit_price`, `ordered`; its `product_code` falls back to the order
line's.

### Projects — factory prices and the quotation's currency (O2, 0255/0256, D414, D415)

| Method | Path | Notes |
|---|---|---|
| GET | `/factory-quotes?project_code=` | `v_factory_quote`: one row per offer — factory, project, client, currency, `quoted_on`, `valid_until`, file, `line_count`, `chosen_count`, `expired`, voided and why, who recorded it. Shown to `may_price_factory('read')` (procurement read, or `project.update`); the table is also readable by sellers because a draft's price is computed from it (0133's screen rule) |
| GET | `/factory-quote-lines?fq_no=&item_no=&project_code=` | `v_factory_quote_line`: one row per price — item, `unit_price` in the offer's currency, lead time, MOQ, `is_chosen` (the item prices from it), `is_latest` (newest live offer from that factory for the item), `expired` |
| POST | `/factory-quotes` | `{project_code, vendor_code, currency: IDR\|USD, lines: [{item_no, unit_price, lead_time_days?, moq?, note?}], quoted_on?, valid_until?, note?, attachment_id?}` — `record_factory_quote` (`may_price_factory('create')`, idempotent): one offer, every line checked before anything is written. A vendor still `supplier` becomes `factory`. The **first** offer for an item is chosen; a newer one (by `quoted_on`) from the factory already chosen takes over; another factory's waits. Answers `{fq_no, lines, chosen, vendor_marked_factory}`. 422 `vendor_unknown`, `vendor_merged`, `vendor_archived`, `not_factory` (kind `qc`/`other`), `bad_currency`, `bad_validity`, `no_such_file`, `no_lines`, `item_unknown` (not this project's), `item_dropped`, `item_twice`, `bad_price` (a positive number), `bad_lead_time` (whole days ≥ 0), `bad_moq`; 404 project. The file is uploaded first as `Factory Quotation` against the project: PROCUREMENT › ops-talaliving › `PENAWARAN PABRIK/{CLIENT}/{PROJECT}` |
| PUT | `/design/items/{item_no}/factory-line` | `{line_id \| null}` — `choose_factory_line` (`may_price_factory('update')`): the offer the item is priced from; null for none. Same one is **noop**. 422 `line_not_for_item`; 409 `voided` |
| POST | `/factory-quotes/{fq_no}/void` | `{reason}` — `void_factory_quote` (`may_price_factory('update')`): never edited, voided; an item priced from it falls back to the same factory's newest live offer, else none (`items_repriced`). A quotation already sent keeps its frozen figures. 422 `reason_required`; 409 `already_voided` |
| PUT | `/vendors/{code}/kind` | `{kind: supplier\|factory\|qc\|other}` — `set_vendor_kind` (`procurement.update`). Same kind is **noop**. 422 `bad_kind`; 409 `merged`. Read as `v_vendor_view.kind` |
| PUT | `/quotations/{no}/currency` | `{currency: IDR\|USD, fx_rate?}` — `set_quotation_currency` (`may_sell('update')`), draft only (409 `not_draft`): the kurs is rupiah per 1 USD, typed, never fetched (D181), and kept whatever the currency. 422 `bad_currency`, `bad_rate` |

A draft line's cost is **typed › the chosen factory offer of its design item ›
the released BOM** (`v_quotation_line_basis`, the one computation the screen and
the freeze share), converted into the quotation's currency at its kurs
(`money_in`: USD to the cent, rupiah to the rupiah; null without a kurs, never
a guess). `v_quotation_line` keeps its columns and appends `currency`,
`fx_rate`, `cost_currency`, `cost_original`, `factory_line_id`,
`factory_quote_no`, `factory_vendor_name` (cost readers only) and
`cost_needs_rate`; `cost_source` gains `factory`. The price is
`quote_price_in(…, currency)`. `send_quotation` refuses `rate_required` for a
USD quotation with no kurs or a line whose cost needs one, and freezes
`frozen_factory_line_id`; `revise_quotation` carries the currency and kurs;
`decide_quotation` writes **rupiah** order lines at the kurs and says so in the
line's note. `v_quotation` appends `currency`, `fx_rate`, `grand_total_idr`
(PPN to the cent in USD); `v_project.current_quote_total` is now rupiah, with
`current_quote_currency` and `current_quote_total_own` appended;
`v_project_outcome` reads the accepted total in rupiah. `v_design_item`
appends the chosen offer — `factory_quote_no`, `factory_vendor_name`,
`factory_unit_price`, `factory_currency`, `factory_lead_time_days`,
`factory_offers` — masked to `may_price_factory('read')`. `may_design('read')`
now includes `procurement.read`.

### Projects — evaluation boards (O9, 0266, D424)

| Method | Path | Notes |
|---|---|---|
| GET | `/evaluation/factories?year=` | `eval_factories` (definer; `procurement.read` or `project.update`): per factory — `orders`, `orders_in_year`, `priced_lines` and `price_diff_pct` (ordered − quoted ÷ quoted, same currency only), `promised_shipped`, `shipped_on_time`, `avg_days_late` (first container out vs the order's promised day), `containers`, `findings_before`, `findings_serious`, `findings_per_container`, `claims`, `orders_accepted`, `orders_rejected` |
| GET | `/evaluation/qc-people` | `eval_qc_people` (definer; `ops_qc.sees_all`): per person — `assignments`, `orders`, `active_days`, `report_days`, `report_rate`, `reports`, `last_report_on`, `containers_while_watching`, `findings_raised`, `findings_serious`, `claims_on_orders`, `orders_accepted`, `orders_rejected` |
| GET | `/evaluation/projects` | `eval_projects` (definer; `project.read`): per project — `opened_on`, `deal_on`, `production_on`, `shipped_on`, `arrived_on`, `done_on` and the days between, `factory_orders`, `orders_accepted`, `orders_rejected`, `claims`, `deal_value`, `deal_currency`, `margin_pct` (only with `project.update`) |

### Projects — what became of a factory order (O8, 0265, D422)

| Method | Path | Notes |
|---|---|---|
| GET | `/factory-orders/outcomes?project_code=` | `factory_outcomes` (definer; `project.read`, `procurement.read` or QC's leadership): every live factory order — name, factory, project, client, issued, promised, `container_count`, `containers_arrived`, `first_arrived_on`, `last_arrived_on` (once all arrived), `work_state` (ORDER_DRAFT · IN_PRODUCTION · SHIPPED · ARRIVED · ACCEPTED · REJECTED), `reminder_on` (last arrival + 3 months), `days_to_reminder`, `needs_confirmation`, the latest decision (`verdict`, `verdict_on`, `verdict_client_person`, `verdict_reason`, `verdict_recorded_by`, `verdict_recorded_at`), `findings_before`/`findings_before_open`, `claims_total`/`claims_open`, `qc_names`. Never a price |
| GET | `/factory-orders/{po_no}/verdicts` | `factory_verdict_history` (definer): every decision, newest first |
| POST | `/factory-orders/{po_no}/verdict` | `{verdict: ACCEPTED\|REJECTED, decided_on, client_person, reason?, note?}` — `record_client_verdict` (`project.update`, idempotent): append-only, the newest holds. Answers `{po_no, verdict, warnings}` (containers still at sea; replacing an earlier decision). Same decision **noop**. 422 `order_unknown` (also a supplier PO), `unknown_verdict`, `date_required`, `date_in_future`, `before_arrival`, `client_person_required`, `reason_required`; 409 `order_cancelled`, `not_arrived` |

Client claims are `POST /qc/findings` with `phase: after_arrival` (0264),
photos uploaded as `Foto QC` against the project.

### Field QC — reports, findings, loading check (O7, 0263/0264, D420)

| Method | Path | Notes |
|---|---|---|
| GET | `/qc/reports?assign_no=&po_no=&include_cancelled=` | `v_qc_report`: day, `stage` (material · construction · finishing · packing · loading), note, person, `is_mine`, order and project (`order_of`), `container_no` (`container_label`), `line_count`, `passed_total`, `rejected_total`, `photo_count`. A QC reads only their own assignment's reports |
| POST | `/qc/reports` | `{assign_no, report_date, stage, lines: [{line_no, passed, rejected?}], note?, delivery_no?, photo_ids?}` — `submit_qc_report` (the assigned QC or `qc.coordinate`, idempotent). `passed` is how many have passed **so far**; `rejected` this visit's. Photos are `Foto QC` files uploaded against `qc_assignment`, linked to `qc_report`. Answers `{report_no, warnings}` (no photo; loading without a container; fewer passed than the last report at the same stage). 422 `date_required`, `date_in_future`, `outside_assignment`, `unknown_stage`, `bad_lines`, `line_not_on_order`, `line_twice`, `bad_count`, `passed_over_ordered`, `container_only_at_loading`, `container_not_this_order`, `no_such_file`; 409 `assignment_cancelled`; 404 |
| POST | `/qc/reports/{report_no}/photos` | `{photo_ids}` — `add_qc_report_photos`. 422 `no_photos`, `no_such_file`; 409 `report_cancelled` |
| POST | `/qc/reports/{report_no}/cancel` | `{reason}` — `cancel_qc_report`: kept, no longer counted. 422 `reason_required`; 409 `already_cancelled` |
| GET | `/qc/reports/{report_no}/lines` | `report_lines` (definer): each line's passed and rejected against what the order asked for |
| GET | `/qc/assignments/{assign_no}/progress` | `assignment_progress` → `line_progress` (definer): per live order line, `passed` at the latest live report, its `qc_stage`, `reported_on`, `report_no`, `rejected_total`, `open_findings` |
| GET | `/qc/assignments/{assign_no}/containers` | `order_containers` (definer): containers loaded from the assignment's order, for the loading check |
| GET | `/qc/findings?po_no=&status=` | `v_qc_finding`: `phase` (production · loading · after_arrival), `finding_kind`, `severity` (minor · major · critical), description, status, resolution, line, report, container, `raised_by_name`, `resolved_by_name`, `photo_count`. A QC reads every finding of an order they watch |
| POST | `/qc/findings` | `{po_no, phase, kind, severity, description, line_no?, report_no?, delivery_no?, photo_ids?}` — `raise_qc_finding` (idempotent): production and loading by a QC watching the order or `qc.coordinate`; after arrival (the client's claim, O8) by `qc.coordinate` or `project.update`. 422 `order_unknown`, `unknown_phase`, `unknown_kind`, `unknown_severity`, `description_required`, `line_not_on_order`, `report_not_this_order`, `container_not_this_order`, `no_such_file`; 403 `not_permitted` |
| POST | `/qc/findings/{finding_no}/resolve` | `{resolution}` — `resolve_qc_finding`. 422 `resolution_required`; 409 `already_resolved` |

`v_qc_assignment` appends `last_report_on`, `report_count`,
`days_without_report` (live assignments: today − the last report's day, or
the day before it started) and `open_findings`. `v_project_production` reads a
factory line's `made` from QC (`project_line_qc`), moves it to `MADE` once
passed in full, and appends `qc_stage`, `qc_reported_on`, `qc_open_findings`.
`create_container` appends `load_warnings` to its `warnings` when the order is
watched by QC: lines not passed in full, major/critical findings open.
`drive_context` resolves a `qc_assignment` to its order's project; `foto_qc`
files go to PROJECT MANAGER `{CLIENT}/{PROJECT}/QC/{YYYY-MM-DD}`.

### Field QC — team and assignments (O6, 0260/0261, D418)

Schema `ops_qc`, module `qc` (`qc.read`, `qc.create`, `qc.update`, admin-only
`qc.coordinate`). Envelopes are stamped `qc` in the database and `production`
in the app.

| Method | Path | Notes |
|---|---|---|
| GET | `/qc/people?include_inactive=` | `v_qc_person`: code, name, phone, city, active, `account_email`, `account_qc_level` (through the definer `account_qc_level`), `active_assignments`, `total_assignments`. A QC sees only themselves |
| POST/PUT | `/qc/people[/{code}]` | `{name, phone?, city?, note?, user_email?}` — `save_qc_person` (`qc.coordinate`): every field as the form holds it; an empty email unlinks. Linking grants `qc: write` when the account holds nothing in `qc` (`granted_qc_write`). 422 `name_required`, `account_unknown`; 409 `account_taken`; 404 |
| PUT | `/qc/people/{code}/active` | `{active, reason?}` — `set_qc_person_active` (`qc.coordinate`): switching off needs a reason (422 `reason_required`); live assignments are said in `warnings`, not refused. Same state is **noop** |
| GET | `/qc/assignments?person_code=&po_no=&project_code=&include_cancelled=` | `v_qc_assignment`: assignment, person, `is_mine`, and the order as a QC may read it (`order_of`: number, status, factory and address, project, client, promised date, `line_count`, `container_count`) — never a price. `state` PLANNED · ACTIVE · ENDED · CANCELLED. A QC sees only their own live ones; the coordinator, `project.update` and `procurement.read` see all |
| GET | `/qc/assignments/{assign_no}/lines` | `assignment_lines` (definer): the order's lines, the client's order line, design item, product code, and the newest `gambar_kerja` of the item. Empty unless the assignment is the caller's or the caller sees all |
| GET | `/qc/assignable-orders` | `assignable_orders` (definer): live factory orders with who already watches each, for whoever sees all |
| POST | `/qc/assignments` | `{person_code, po_no, starts_on, ends_on?, note?}` — `assign_qc` (`qc.coordinate`, idempotent): `assign_no` `qca-…`, `account_linked`, `others_on_order`. 422 `person_unknown`, `order_unknown`, `not_factory_order`, `start_required`, `end_before_start`; 409 `person_inactive`, `order_closed`, `already_assigned` |
| PUT | `/qc/assignments/{assign_no}/end` | `{ends_on}` — `end_qc_assignment` (`qc.coordinate`). 422 `end_before_start`; 409 `cancelled`; same date **noop** |
| POST | `/qc/assignments/{assign_no}/cancel` | `{reason}` — `cancel_qc_assignment` (`qc.coordinate`): kept, with its reason. 422 `reason_required`; 409 `already_cancelled` |

### Delivery — containers (O5, 0258/0259, D417)

| Method | Path | Notes |
|---|---|---|
| POST | `/containers` | `{project_code, loaded_on, container_no, seal_no?, container_size?: 20\|40\|40HC, po_no?, etd?, eta?, bl_no?, note?, lines: [{project_line_id, qty, note?}]}` — `create_container` (`delivery.create`, idempotent): runs `create_delivery` (lines against ready-to-ship, project to SHIPPED), then records the container on it (`delivery_mode = container`). The number is cleaned (spaces, dashes, case) and must be ISO 6346-shaped; a mismatching check digit comes back in `warnings`. Answers `{delivery_no, container_no, project_moved, warnings}`. 422 `container_no_required`, `bad_container_no`, `bad_size`, `eta_before_etd`, `po_not_this_project`, `line_not_on_order`, and `create_delivery`'s refusals; 409 `container_in_use` (live elsewhere), `po_cancelled` |
| PUT | `/containers/{delivery_no}` | `{container_no, seal_no, container_size, etd, eta, bl_no}` — `update_container` (`delivery.update`): every value as the screen holds it, null clears; until it arrives. Same values is **noop**. 422 `not_a_container` and the field refusals above; 409 `closed`, `container_in_use` |
| POST | `/containers/{delivery_no}/documents` | `{kind: packing_list\|bill_of_lading, attachment_id}` — `file_container_doc` (`delivery.update`): links a file uploaded as `Packing List` / `Bill of Lading` against the delivery (PROJECT MANAGER › ops-talaliving › `PENGIRIMAN/{CLIENT}/{PROJECT}`). 422 `not_a_container`, `unknown_kind`, `no_such_file` |

`v_delivery` appends `delivery_mode`, `po_no` (through the definer `po_no_of`,
so logistics sees the number without reading orders), `container_no`,
`seal_no`, `container_size`, `etd`, `eta`, `bl_no`, `container_docs` and
`days_past_eta`. `drive_context` resolves a `delivery` to its project's client
and project folders.

### Projects — production route and factory orders (O3, 0257, D416)

| Method | Path | Notes |
|---|---|---|
| PUT | `/projects/{code}/lines/route` | `{line_nos: int[], route: WORKSHOP\|FACTORY}` — `set_line_route` (`project.update` or `procurement.update`). Same route is **noop**. 422 `unknown_route`, `lines_required`, `line_unknown`; 409 `on_factory_order` (back to the workshop while on a live factory order), `has_job_orders` (to a factory while a Job Order is live) |
| POST | `/factory-orders` | `{project_code, vendor_code, currency: IDR\|USD, fx_rate?, expected_delivery?, note?, dp_percent?, lines: [{line_no, qty?, unit_price?}]}` — `create_factory_order` (`procurement.create`, idempotent): a DRAFT PO with `project_id`, currency and kurs; each line names its `project_line_id`. Without a price a line takes this factory's price for its design item (`factory_price_of`: the chosen offer when it is this factory's, else its newest live one), converted at the order's kurs. A supplier becomes `factory`; `approve_goods` holders confirm in the same act. Answers `{po_no, lines, currency, project_code, self_confirmed, same_factory_order, needs_rate}`. 422 `project_not_found`, `vendor_required`, `not_factory`, `unknown_currency`, `bad_fx_rate`, `dp_out_of_range`, `lines_required`, `line_named_twice`, `line_unknown`, `not_factory_route`, `bad_qty`, `bad_price`, `price_required` (no offer and no typed price, or an offer in the other currency without a kurs); 409 `project_closed`, `line_already_ordered` |
| PUT | `/purchase-orders/{po_no}/fx-rate` | `{fx_rate}` — `set_po_fx_rate` (`procurement.update`), draft only. Same kurs is **noop**. 422 `not_foreign`, `bad_fx_rate`; 409 `already_issued` |
| GET | `/projects/production?project_code=` | `v_project_production`: one row per order line — route, design item, Job Orders, `made` (workshop's Job Orders, or QC's latest passed count for a factory line — 0264), factory order (`factory_po_no`, status, vendor, promised date, `factory_days_late`), `delivered`/`arrived`/`installed`, `stage` |

`issue_po` now refuses `fx_rate_required` for a USD order without its kurs and
moves the project of a factory order to `IN_PRODUCTION` (answer carries
`project_code`, `project_moved`). `amend_po_line` keeps `project_line_id` and
rounds the total in the order's currency (`po_line_total`). `v_po_status`
reads `contract_value`, `value_received` and `credit` in **rupiah at the
order's kurs** (zero while a USD order has none — `needs_rate`) and appends
`currency`, `fx_rate`, `contract_value_own`, `needs_rate`, `project_id`;
`v_po_board` appends `currency`, `fx_rate`, `contract_value_own`,
`needs_rate`, `project_code`, `project_name`, `project_id`; `v_po_detail` the
same plus `project_line_nos` (PO line → order line); `po_approval_card` adds
`currency`, `fx_rate`, `contract_value_own`, `project_code`. `v_project_line`
appends `route`, `design_item_id`, `design_item_no` and the factory order's
`factory_po_no`, `factory_po_status`, `factory_vendor_code`,
`factory_vendor_name`, `factory_expected_delivery`, `factory_issued_at`, read
through the definer `factory_order_of_line` (no price) so project readers see
it without reading purchase orders.

### Projects — meetings (P3, 0224)

The client log (0134) stays the one log of contact. Any entry can carry
**attendees** (meetings and visits only), **minutes as lines**, and **files**.
Service `crm` in the app, stamped `procurement`. The log is the sellers'
(`may_sell`, D375); a meeting's lines are also read and closed by the drafters
(`may_design`), who do not read the log.

| Method | Path | Notes |
|---|---|---|
| POST | `/clients/activities/meeting` | `{…ActivityInput, attendees?: [{side, user_id?, name?, role?}], points?: [{kind, body, item_no?, owner_id?, due_on?}]}` — `log_meeting`: the entry by `log_client_activity`'s rules, then its lines; **a refused line writes nothing**. `side` `tala` (an active account) · `client` · `third_party` (a name). `kind` `decision` · `revision` · `action` · `note`. 422 `attendees_meeting_only`, `attendee_unknown`, `attendee_name_required`, `unknown_side`, `unknown_point_kind`, `point_body_required`, `item_unknown`, `item_other_project` (an item of the entry's project only), `owner_unknown`, `due_before_meeting`. Idempotent by key |
| POST | `/clients/activities/{id}/lines` | `{attendees?, points?}` — `add_meeting_lines`: more minutes after the meeting, numbered after the last; nothing written changes. Noop when empty |
| POST | `/meeting-points/{id}/close` | `{note?}` — `close_meeting_point`: a revision request or an action done, once (noop after). 422 `not_closable` for a decision or a note. Sellers and drafters |
| GET | `/clients/activities/{id}/attendees` | `v_meeting_attendee` in order — an account's name read from the account |
| GET | `/meeting-points?activity_id=&project_code=&item_no=&open=` | `v_meeting_point`: the line, its item, who does it, by when, and `state` — `noted` (decision, note) · `open` · `overdue` · `done` |
| GET | `/meeting-people` | `meeting_people()` — every active account, for TALA's side |

`v_client_activity` adds `attendee_count`, `point_count`, `open_points` and
`file_count` at its end. Files go through `documents.upload` with `entity:
client_activity` and the entry's id (minutes, survey photo, brief → PROJECT
MANAGER `<client>/<project>/04 MEETING/<date> <KIND>`; client drawing and
reference → DRAFTING `<client>/<project>/00 DARI KLIEN/<date> <KIND>`; no
project → `<client>/00 UMUM/…`). Token `{MEETING}`.

`POST /pr` accepts `project_code` as well as `project_id`: another service
knows the public code, never the internal id (ADR-004). A request created from
a bill of material arrives as a **draft** with `source_wo_no` on every line —
it is a requirement, not a decision to spend (D151).

`contract_value` is the agreed order value. It is **not** an invoice and not a
quotation, and nothing in this system produces either yet (Q37).

## `accounting`

| Method | Path | Notes |
|---|---|---|
| GET | `/accounts` | with balances from `v_account_balance` |
| GET | `/transactions` | `?account=&type=&category=&project=&from=&to=&vendor=&status=&q=&include_void=&limit=&offset=`. `project` (by code) and `from`/`to` are on the ledger screen since `0280` (L7): a project select, two date inputs, and `?project=` in the address; each row carries `project_name` beside `project_code`. Paged at the service — the meta carries `total`, so a screen can say "page 2 of 9" rather than "next" into the dark. Voided rows are excluded unless asked for, so the page count matches what the reader sees |
| POST | `/transactions` | the **one write seam**. Requires `source_ref`; a repeat is `duplicate`, never a second row. **422 without at least one primary document** — nota, transfer proof or photo of what arrived (D85); supporting documents may ride along but cannot stand alone. **422 when a purchase type carries no lines, no vendor, or an `item` line without quantity or unit price** (D86 — a `fee`, `tax`, `shipping`, `discount` or `other` line is an amount, `0271`), and when the lines do not add up to the amount with discounts counted minus. Each line carries `kind` (sent, or guessed from its description); amounts are never negative (`line_amount_negative`). Optional `billed_currency` + `billed_amount` keep a bill written in another currency (both or neither, three letters, not IDR). **422 `foreign_account` on a non-rupiah account** (`0300`, D458): its amount is in its own currency, so a row of its own there must state it — `billed_currency` = the account currency and `billed_amount` = the amount; a leg written by `post_transfer` is settled there. The inbox seams carry no billed arguments, so from Verifikasi a single row on BCA USD 081 is always refused and the message names *Leadership accounts → Record conversion*. The files are linked in the same act, so an undocumented row never exists |
| GET | `/transaction-types` | the thirteen, with `is_purchase` — which decides whether a row is expected to name what it bought and who from — and `category` (`0274`): what the summary counts its rows as |
| PUT | `/transaction-types/{code}/category` | `set_type_category` (`0274`): one of the ten; accounting write access. **422** `unknown_category` |
| POST | `/transfers` | `post_transfer` (`0282`, L15): money between two of our own accounts in one act — `from`, `to`, `amount_idr`, `documents` (a transfer proof or statement, D85), `trx_date`, `description` (default *Transfer A → B*), `fee` (its own BANK CHARGES row on the source), `billed_currency`/`billed_amount` **required when either end is not a rupiah account** (`0285`, D444): the leg on the foreign account is written in that currency from `billed_amount`, the rupiah leg takes `amount_idr` and keeps the foreign amount as its billed columns, so the rate reads from either row; two foreign accounts of one currency move `amount_idr` in that currency. Writes the OUT, the IN and the fee through `post_transaction` with one `transfer_id`; answers the three `trx_no`s plus `out_amount`/`in_amount`. `post_ledger`. **422** `same_account`, `no_such_account`, `amount_positive`, `fee_negative`, `billed_required`, `billed_currency` (does not match the foreign account), `currency_pair` (two different foreign currencies), and `post_transaction`'s own (`evidence_required`, …); a refusal after the first row rolls the whole act back |
| POST | `/conversions` | `record_conversion` (`0298`, D456): a currency conversion as the bank advice states it — `trx_date`, `foreign_before` (USD awal), `foreign_amount` (dikonversi), `rate` (optional), `idr_amount` (IDR diterima), `idr_after` (the rupiah account's balance after, optional), and the evidence: `inbox_ref` + `also_inbox_refs` (every file of the Chat message, linked to both legs) or `documents`. Writes the transfer pair (`book_evidence_to_transfer`/`post_transfer`, 081 leg in dollars), the `fx_conversions` row, and the state after it on each `anchored`/`state_only` side. `post_ledger` + `approve_funds`. **422** `not_a_conversion`, `before_short` (USD awal below the amount), `rate_mismatch` (amount × rate ≠ rupiah by more than 1), `evidence_required`; the transfer seam's own refusals relayed. A USD awal that does not follow the previous USD sisa is **not** refused (`v_fx_conversion.foreign_jump`) |
| POST | `/accounts/{code}/states` | `record_account_state` (`0298`): the balance a bank screen showed — `as_of`, `balance` (the account's own currency), `inbox_ref` (filed NOTED) or `attachment_id`, `after_trx_no` (read right after that row; default end of day), `note`. Only on an `anchored`/`state_only` account (**422** `running_account`). The same inbox file again for the same account answers `already_recorded`. `post_ledger`; `approve_funds` on a leadership account. Void: `POST /accounts/states/{id}/void` with `reason` (`void_account_state`) |
| GET | `/accounts/states`, `/conversions` | `v_account_state` (each reading with the previous one, `recorded_movement` and `unrecorded` — what the bank moved that no row explains) and `v_fx_conversion` (the 081 log: USD awal, dikonversi, kurs, IDR diterima, USD sisa, IDR sisa, `foreign_jump`). Hidden without `approve_funds` (D391) |
| GET | `/transactions/{trx_no}/history` | the audit trail of one row, with what changed field by field (D84) |
| GET | `/transactions/{trx_no}` | one call: the row, its lines (each with `id`, `line_no`, `kind` — the a/b letter is derived from `line_no`, D436), its `transfer_legs` (the other rows of the same transfer, `0282`; a leg on an account the reader may not see is absent), its allocations (each naming the request line it settled and, since `0280` (L7), that line's current GOODS decision: `approved`, `approved_by` (e-mail, D19), `approved_at`, `approval_channel`, `approved_amount` — null for a PO, an undecided line, or a reader without `procurement.read`), the PR/PO path, and `billed_currency` / `billed_amount` when the bill was not in rupiah (`0271`). A drawer that needs three calls renders in three stages |
| PATCH | `/transactions/{trx_no}` | correct a row in place (`edit_transaction`): amount and description (`0101`), vendor / project / type (`0105`), account (`0204`), **IN/OUT** (`0269`, D430), the bill in another currency (`0271`: `billed_currency` `""` clears both, a code sets both with `billed_amount`; the amount alone changes it on a row that already has a currency — no remark, the rupiah did not move), **the date** (`0288`, D446: `trx_date`, appended last; the `trx_no` is kept; a transfer's live legs move with it, each with its own audit row). A remark is required for the amount, for IN/OUT and for the date. **422** `date_in_future`. **409** `statement_matched` (amount, account, IN/OUT, date — also when another leg of the transfer is matched), `direction_allocated` (IN/OUT on a row paying request lines or orders), `transaction_void`; **422** `billed_together`, `billed_currency`. Balances after it move by themselves (`0268`) |
| PUT | `/transactions/{trx_no}/lines` | rewrite the row's whole detail (`set_transaction_lines`, `0273`, D434): kinds, items, qty, prices, amounts — Σ = the row's amount, which never changes here; the same kind/sign rules as posting; `lines: null` stamps the row *confirmed as it is*. Old and new detail in the audit trail; `lines_reviewed_at/by` stamped. **409** `transaction_void`, `statement_matched`; **422** `lines_do_not_add_up`, `detail_required`, `line_amount_negative`, `unknown_line_kind`, `line_detail_required`, `no_such_item` |
| GET | `/inbox/{ref_id}/line-candidates` | `inbox_line_candidates` (`0281`, L6, §6.4): the approved request lines still owed money (`v_line_coverage.remaining > 0`), ranked for this document — the `pr-…-Lxx` the message names (`extracted.caption`, else `.note`) first, then the reading's vendor, then an amount within tolerance, newest decision first; each with the decision (0280) and `caption_match` / `vendor_match` / `amount_match`. `resolve_inbox`. A read |
| POST | `/inbox/{ref_id}/book-to-line` | `book_evidence_to_line` (`0281`, L6): verification's sixth road — `post_from_line` with this inbox document as the proof (kind from the reading), then the inbox row(s) (`also_ref_ids`, the same photo) CONFIRMED with `produced_trx_no` and `produced_pr_line_no`, in one act. Vendor, project, item and the allocation come from the line. `post_ledger` + `resolve_inbox`. **409** `already_resolved`; **422** `line_required`; `post_from_line`'s own refusals relayed |
| POST | `/inbox/{ref_id}/book-to-transfer` | `book_evidence_to_transfer` (`0283`, L16): verification's seventh road — `post_transfer` (`0282`) with this inbox document as the proof on the OUT, the IN and the fee, then the inbox row(s) (`also_ref_ids`, the same photo) CONFIRMED with the OUT leg as `produced_trx_no`, one act. `post_ledger` + `resolve_inbox`. **409** `already_resolved`; `post_transfer`'s own refusals relayed |
| GET | `/ledger/drafts` | the documents still PENDING in the inbox, grouped into one draft per transaction (D445, L19) by `buildDrafts` (`src/services/accounting/drafts.ts`) over four reads: the pending rows, the rows decided in the last five days (late documents), `draft_apart`, the account codes. Each draft: level (`hi`·`mid`·`lo`·`loose`), score, reasons, documents (head = payment proof), road (`transaction`·`transfer`·`pay_line`·`link`), proposed amount/account/date/vendor/lines. Computed, never stored |
| POST | `/ledger/drafts/{key}/confirm` | `confirm_draft` (`0286`): the head document through `book_evidence_group` / `book_evidence_to_transfer` / `book_evidence_to_line` (or none, on `link`), every other document `link_evidence`d to the same row, lines with `doc` pointed at their document (`set_line_evidence`) — one act; a refusal anywhere rolls all of it back and is relayed whole. Records `draft_decisions` with `p_shown` (level, score, reasons, proposed). `post_ledger` + `resolve_inbox`. **409** `already_resolved` (a document was decided elsewhere; reload) |
| POST | `/ledger/drafts/{key}/dismiss` | `dismiss_draft` (`0286`): every document `resolve_inbox`ed as REJECTED (`reject`) or NOTED (`note`), reason required. `resolve_inbox` |
| POST | `/ledger/drafts/{key}/split` | `split_draft` (`0286`): the grouping was wrong — every pair of the draft's files (or one file, `detach`, against the rest) into `draft_apart`, never paired again; the documents stay PENDING. `resolve_inbox` |
| PUT | `/transactions/{trx_no}/line-evidence` | `set_line_evidence` (`0279`, L11, §6.7): which attached document each line was read from — `pointers: [{line_no, attachment_id|null}]`, the whole map at once; the document must be linked live to this row; `post_ledger`; before/after as `{line_no: attachment_id}` in the audit trail; equal = `noop`. `book_evidence` fills it for a Chat reading's lines when nothing is pointed yet. **409** `transaction_void`; **422** `pointers_required`, `no_such_line`, `document_not_attached` |
| GET | `/transactions/lines?trx_no=…` | the a/b lines of a page of rows in one read (`v_transaction_line`, `0273`), each with `trx_no`, `kind`, `item_code`/`item_name` — the ledger table draws them under their parent (D437) |
| PUT | `/transactions/{trx_no}/category` | `set_transaction_category` (`0274`): this row's own category, beating its type's; `""` clears it; equal to the type's = no override. `post_ledger`; before/after in the trail. **409** `transaction_void`; **422** `unknown_category` |
| GET | `/reports/categories?year=` | `v_category_month` · `v_project_spend` · `v_vendor_spend` · `v_transfer_month` for one year, read together (`0274`, L9): the ledger counted by category, a fee line to bank and a tax line to tax whatever the row says. `approve_funds` on the screen; the views themselves read as the ledger does |
| GET | `/reports/runway` | *berapa bulan* (L10, §6.9): cash on the accounting accounts ÷ the average of the last three finished months of `payroll · fixed · overhead · bank · tax`, with and without the same months' average income; `v_category_month` + `v_account_balance`, arithmetic in `runway.ts` shared by both layers |
| GET | `/redetail-queue` | rows still to re-detail (`v_redetail_queue`, `0273`): money out with a document, dated 2026, not yet stamped, and looking lumped (`single_line`, `fee_tail`, `is_purchase`); `is_ecommerce` flags the three-line rule (D435). `?q=&limit=&offset=`, newest first |
| POST | `/transactions/{trx_no}/void` | amount → 0, reason mandatory. Reversible |
| POST | `/transactions/{trx_no}/complete` | mark COMPLETED. §10.1 item 15 — never built in v1, built here |
| POST | `/allocations` | `{trx_no, pr_line_no, amount, method}`. **422 if Σ allocations would exceed the transaction** (A9) |
| POST | `/allocations/{id}/supersede` | corrections are new rows |
| POST | `/transactions/from-line` | **paying a request line is one act** (D53): writes the transaction, the allocation to the line, and the document link, with the PR line number in the ledger description. Requires the `post_ledger` authority. `source_ref = pr-line:<line_no>:<date>:<amount>`, so a retry is `duplicate` — never a second payment. **422** when the line does not exist, **409** when it was removed or the same payment is already posted |
| GET | `/documents/{attachment_id}/coverage` | **what one document is already holding up** — every ledger row it stands behind, every request line those rows reach, and **every payment against each line, including the halves paid against other documents** (D206). `gap` is `document_amount − covered_total`, and it is **null, not zero, when the document's own value was never read**: a gap measured against an unknown is the whole amount wearing a different name |
| GET | `/transactions/{trx_no}/coverage` | the same three questions asked of the **row being linked to** — the paper already on it, what it already pays, and how much of it is allocated to nothing yet (D207). This is the one that decides whether *link* is the right road; the document's own coverage is empty while it sits in the queue and decides nothing |
| GET | `/review` | the PENDING queue |
| GET | `/review?direction=in` | the same queue, filtered to money coming IN — a transfer proof leadership dropped in chat, waiting to be booked (D81) |
| POST | `/review/{ref_id}/confirm-in` | book one as an IN transaction: writes the row, files the photo against it, closes the inbox row with `produced_trx_id`. The amount is confirmed by a person, never taken from the extraction (A13). `post_ledger` |
| GET | `/incoming` | money already booked into a paying account, with the proof on each row — what the payment-round screen offers instead of asking somebody to retype an amount the ledger already holds |
| POST | `/review/{ref_id}/confirm` | → a transaction. `Others` may be booked too; the person chooses the road (D441) |
| POST | `/review/{ref_id}/attach` | → links to existing transactions, creates no money |
| POST | `/review/{ref_id}/reject` | recorded, never discarded |
| POST | `/review/{ref_id}/rows` | add an item the extraction missed |
| GET | `/statements` · `/statements/{no}` | every uploaded rekening koran, with each line's status and the ledger rows that look like it — suggestions, never applied (D180) |
| POST | `/statements` | upload one. **409** re-uploading the same account and period. The two balances are typed from the statement header and checked against the sum of the lines (D182) |
| PUT | `/statements/{no}/lines/{id}/rate` | the rate the bank gave that day, for a foreign line. Typed, never looked up (D181) |
| POST | `/statements/{no}/lines/{id}/match` | tie the line to a ledger row that already exists. **409** if that row is already tied to another line |
| POST | `/statements/{no}/lines/{id}/book` | **creates** the ledger row, with the statement as its evidence. `post_ledger`; **422** on a foreign line with no rate |
| POST | `/statements/{no}/lines/{id}/ignore` | left out, with a reason. Never deleted |
| GET | `/reports/cashflow`, `/reports/liquidation` | |
| GET | `/cashflow?from=YYYY-MM` | leadership's cashflow (D392): twelve months of weeks (1–7, 8–14, 15–21, 22–end) from `from` (default this month) — opening per account, weeks and months with planned / actual / used / closing, in and out rows (calendar bills, subscriptions, own lines), *not in the plan* per week, the verdict, the month to date. Computed by `buildCashflow` from `cash_plan(p_from)`, the five `cashflow_*` tables and `cashflow_ledger(p_from, p_to)`. **403 without `approve_funds`** |
| POST | `/cashflow/lines` · `/cashflow/lines/{id}` | an own line: name, IN/OUT, category on that side, weekly / monthly / once, amount per occurrence, bill date, months, growth % per month, optional ledger category / vendor / project. **422** wrong-side category, once without date, monthly without day, growth outside −99..100, end before start |
| DELETE | `/cashflow/lines/{id}` | off the cashflow (`active = false`); realisations kept |
| PUT | `/cashflow/bills/{source_ref}` | the cashflow's change to a calendar bill or subscription (`component:<uuid>` / `sub:<uuid>`): own amount or null (follow the calendar), growth, group, leave out. One row per bill; the calendar is untouched. **404** no such bill |
| PUT | `/cashflow/weeks/{line}/{week_start}` | one week's total for one line, or null for *not this week*; a reason is required; `week_start` is the 1st, 8th, 15th or 22nd. A bill with no row yet gets one. `DELETE` undoes it (`noop` when there was nothing) |
| POST | `/cashflow/lines/{id}/receipts` · `DELETE /cashflow/receipts/{id}` | money that actually moved against an own line. **422** in the future or an unknown ledger row; **409** a ledger row already used by another realisation |
| PUT | `/cashflow/openings/{month}` | a typed starting balance for the month (null clears it, back to the ledger's) |
| PUT | `/cashflow/settings` | the safe minimum balance and the ledger categories that are transfers between our own accounts |

**Validation at the seam** (ADR-004): `POST /allocations` calls
`procurement.GET /pr/lines/{line_no}` before writing. A line that does not
exist is a 422 with the line number echoed — not a text field written
hopefully and validated by a sweep three hours later.

Liquidation:

| Method | Path | Notes |
|---|---|---|
| GET | `/fundings` | every transfer of operating money into an account that pays people, newest first, with how long each one lasted (D106). Real since `0274` (`v_funding`): a row counts as a funding when it is money **in, of category transfer**, on an accounting-custody account |
| GET | `/fundings/{trx_no}` | one transfer: the balance before it, every row that left before the next transfer arrived with the transfer counting down, and the split by type, vendor and project |

Payment calendar:

| Method | Path | Notes |
|---|---|---|
| GET | `/cash/plan` | twelve months from the current one: every recurring line, planned against actual, the *not in the plan* row, and the month the money runs out. Computed, never stored (A3) |
| GET | `/cash/due` | the next three weeks and anything already late, by date — the same events the month expansion uses (D116) |
| GET | `/cash/bills/{month}` | **accounting's monthly bills list** (D228). One month of `/cash/plan` re-cut: per line the planned figure, what has actually been paid, what is still outstanding, how many days away it is, **last month's figure** and the percentage between them, and whether that gap is unusual by `ops.bill_anomaly_percent` (D229). `last_month` is null where no comparable line existed — never zero, and a new line is never an anomaly. Reads through `cashPlan()` rather than beside it, so the two screens cannot disagree |
| GET | `/cash/plan/{month}` | one month opened up: every dated movement in order with the balance running down, the first day it goes under, the lowest point, and the undated obligations no day can hold (D115) |
| POST | `/cash/components` | **`accounting: admin` only** — the estimates belong to leadership (D233). `{name, direction, amount, frequency, due_day \| due_weekday \| due_date, type_code?, vendor_id?, account_id?}`. `frequency` is `weekly`, `monthly` or `once`, and `amount` is **per occurrence** (D113). **422** without the date a one-off needs. **409 when another *standing* line already claims that category** (D110) — a one-off may share one, because it is dated and claims first |
| PATCH | `/cash/components/{id}` | **`accounting: admin` only** (D233). Estimate, day, name, or `active: false` to take it off the calendar. The audit row carries before and after |
| PUT | `/cash/components/{id}/months/{month}` | **`accounting: admin` only** (D233). One month that differs. **422 without a reason** — in three months nobody remembers why one cell is bigger |
| POST | `/cash/settlements` | `{component_id, month, trx_no}` — naming the ledger row that paid a bill. **409 if that row is already named by another line.** The calendar never posts a transaction: money is recorded in the ledger, with its evidence, and named here afterwards (D112) |

## `documents`

| Method | Path | Notes |
|---|---|---|
| POST | `/upload` | multipart, ≤15 MB. Returns `attachment_id` + `sha256` + `duplicate_suspect` |
| POST | `/links` | link an attachment to an entity with a `kind` |
| GET | `/{id}` | signed URL, short TTL |
| GET | `/{id}/thumb?size=220\|400\|800` | server-side, cached |
| GET | `/by-entity/{entity}/{entity_no}` | everything attached to a thing. Since `0217` the entities include `project`, `client` and `quotation` |
| GET | `/filing-preview?kind=&entity=&entity_no=` | `filingPreview` — where a file of this kind, filed against this record, would go: `{drive, path, filed_in}`, from `ops_core.drive_folder_for` (the same answer the upload route gets). **422 `drive_not_configured`** while the kind's shared drive is not recorded — said before anything is uploaded |

**A sale's files (0217, P1).** `upload` also takes `entity_no` (the record's
number: a project's files go to `<client>/<project>/<task>` under the drive's
`ops-talaliving`, a quotation's to its project's, a client's to
`<client>/00 UMUM`) and `origin` (`tala` · `client` · `third_party`, who made
the file; stored on the file, read back on every attachment, never guessed).
**422 `unknown_origin`**, refused by the route before Drive and again by
`attach_file`. Ten kinds: Client Brief, Site Survey Photo, Proposal, Meeting
Notes and Contract / SPK to PROJECT MANAGER; Client Drawing, Client
Reference, Moodboard, Layout / Floor Plan and Render to DRAFTING.

The size limit sits **below** the framework's body limit deliberately, so a
too-large file gets a 413 that names the limit instead of a connection that
dies — the same reason `john-lau` set 15 MB under Next's 16 MB.

## `hr`

| Method | Path | Notes |
|---|---|---|
| GET | `/employees` | `?include_left=1` to see people who have gone. Sorted by `employee_no` |
| GET | `/employees/{employee_no}` | |
| GET | `/employee-accounts` | `ops_hr.v_employee_account` over the definer `employee_accounts()` (D329): per employee — number, name, position, unit, active — and the linked account's email, name and `is_active`. **`it.read` or `hrd.read`**; nothing about pay. IT → Pengguna & akses searches it to link; HR → Karyawan shows it read-only |
| POST | `/employees/{id}/account` | `{user_id}` or `{user_id: null}` to unlink — `ops_hr.link_employee_account` (D329), writing `employees.user_id`, the link `my_employee_id()` reads. **`it.manage_users`** (IT does the input). 409 `employee_has_account` (names the account there) · 409 `account_linked_elsewhere` (names the employee) · 403 `employee_left` · 404; `noop` for the same link twice. Unlinking is never refused. Trail: `hr/employee/account.link` · `account.unlink`, with the email before and after |
| POST | `/employees` | create or update by `employee_no`. Carries **pokok** (`base_rate`) and **tunjangan harian** (`allowance_rate`) as separate fields (D250); `allowance_rate` omitted means **unchanged**, never zero, so a save that forgot the field cannot quietly stop paying somebody's allowance. A change to either puts the figure **before and after** on the audit row — "when did his rate go up, and who said so" is the question a payroll dispute turns on. `email`, `phone` (D349) and the emergency contact `emergency_name`, `emergency_relation`, `emergency_phone` (D406, `0251`): absent keeps, blank clears; 422 `emergency_name_required` · `emergency_phone_required` · `emergency_phone_invalid` · `emergency_is_own_phone`; none of them copied into the audit row |
| POST | `/employees/{employee_no}/offboard` | `{left_on, reason}` — `ops_hr.offboard_employee` (D337): `active = false`, `left_on`; nothing deleted. **`hrd.update`**. 400 `reason_required` · 400 `left_before_joined` · 409 `already_left` · 404. Returns the employee plus `taps_after`, the taps already on file after the date. Trail: `hr/employee/offboard` with the reason |
| POST | `/employees/{employee_no}/reinstate` | `{reason}` — `ops_hr.reinstate_employee` (D337), the undo. **`hrd.update`**. 400 `reason_required` · 409 `already_active` · 404. Trail: `hr/employee/reinstate` with the date it cleared |
| GET | `/timesheet?from=&to=&unit=` | the grid: every person × every office day, plus `needs_review` and `marked` counts |
| GET | `/timesheet/{employee_no}/{work_date}` | one day: every tap, the slot the rule gave it, the issues |
| POST | `/attendance/import` | `{filename, rows[]}` from the reader's export. Returns `{import_id, added, duplicates, unknown[], after_left[]}`. **The file is never refused for the people it does not know** (D337): an unknown number and a tap after somebody's last working day (`after_left`, with name and `left_on`) are set aside and named; everybody else is filed. Numbers match through `ops_hr.machine_no` (`B-0019` = `019` = `19`). **Never creates a person** — an unrecognised machine number comes back with its tap count (D143). Idempotent on `(employee, at)`, so re-uploading a file adds nothing |
| POST | `/attendance/scan` | a tap the machine missed. `reason` required (D137) |
| POST | `/attendance/tap` | a tap from the person's own phone — `ops_hr.tap_self(lat, lng, accuracy_m, note, photo_id, key, kind, client)` (D307, D332, D369, D432). `client` optional: the phone's own context (`device_id`, `device_at`, `app_build`, …), stored as sent in `scan_traces`; the address, user agent and session are read by the seam from the request and are not parameters. Never refused for a missing or malformed `client`. `kind` optional: `in` · `break_out` · `break_in` · `out` · `ot_start` · `ot_end` · `away_out` · `away_back`; a tap that says a slot fills it in the reading, keluar/kembali are said as a note and not read. 400 `bad_kind` · 400 `off_site_needs_note` / `away_needs_note` (both carry the location verdict in `detail`; the same call with a note writes it) · 403 `no_employee_link`. Never refused for its order |
| GET | `/attendance/my-network` | `ops_hr.my_network()` (D432) — the caller's own address as the database sees it, and `site_code` when it is a site's office network. For HRD standing on the office Wi-Fi |
| POST | `/work-sites/{code}/networks` | `{networks[]}` — `ops_hr.set_site_networks` (D432), the whole list. **`hrd.update` or `it.update`**. 400 `bad_network` · `private_network` (a LAN address never reaches the server) · `network_too_wide` (wider than /24, /48) · `too_many_networks` (20) · 404 |
| POST | `/day-marks` | `{work_date, kind, reason, employee_no?}` — omit the employee and it covers the whole office. 409 if that day is already marked for that scope |
| GET | `/tasks` | `?assignee_no=&status=`. **Overdue first, then blocked, then by date** — the board's job is to put what somebody has to deal with at the top |
| POST | `/tasks` | `{assignee_no, title, due_date, detail?, ref_kind?, ref_no?}`. Both the owner and the date are **required**: a task with no owner is a note, and one with no date is one nobody can tell is late (D260). 409 for somebody who has left |
| POST | `/tasks/{task_no}` | `{action: "done" \| "block" \| "unblock" \| "cancel", reason?, done_on?}`. **422 without a reason** on `block` and `cancel` — blocking lifts the task out of the assignee's score, and something that removes a penalty has to say why; cancelling leaves no other trace. `done_on` records the day it was finished rather than the day it was typed (D148's rule). `noop` on unblocking something that is not blocked |
| POST | `/tasks/{task_no}` (since `0210`) | actions are now `start \| done \| block \| unblock \| cancel \| reopen`. **The assignee may call `start`/`done`/`block`/`unblock` on their own task** with no HRD grant (D368); their `done` is **422 `delivered_required`** without `delivered` and **422 `done_on_self`** with any `done_on` but today. `cancel` and `reopen` are HRD's — 403 for the assignee. `reopen` needs a reason and is 409 `task_not_done` unless DONE, 409 `goal_closed` inside a closed goal |
| POST | `/tasks` (since `0210`) | also `{goal_no?, waits_on_no?}`. 422 `waits_on_needs_goal`, `waits_on_other_goal`; 409 `goal_closed`, `waits_on_cancelled` |
| POST | `/tasks/{task_no}/plan` | `edit_task` — **full state** `{due_date, assignee_no, goal_no, waits_on_no, chase_date}` (null = none). 422 `due_in_past` when the date moves into the past, `waits_on_self`, `waits_on_cycle`; 409 `has_dependents` when a part another part waits on leaves its goal, `task_closed`. A new person clears *read*, *started* and the chase. `noop` when nothing changed |
| GET | `/goals` | `?include_closed=`. `list_goals()`: open goals by **rank**, then closed newest first — HRD all; anybody else the goals they own or hold a part in. Progress counts are over **every** part, whoever reads them (D367) |
| GET | `/goals/{goal_no}/board` | `goal_board()`: every part — title, deliverable, hand-over note, holder, state, predecessor, `waiting`, `is_mine`. **No chase notes.** Empty for a goal the reader may not see, indistinguishable from one that does not exist |
| POST | `/goals` | `save_goal` — new (`goal_no` absent) joins the **bottom** of the order; `{title, outcome, owner_no, target_date, detail?}`. 422 `outcome_required`, `target_required`; 409 `goal_closed`, `employee_left` |
| PUT | `/goals/order` | `rank_goals` — `{goal_nos[]}`, **every open goal, most important first**. 409 `order_stale` when the list is not exactly the open goals; `noop` when unchanged |
| POST | `/goals/{goal_no}/close` | `{action: "done" \| "cancel", note?}` — note required to cancel. **409 `parts_still_open`** while any part is open; the goals behind close ranks |
| GET | `/kpi?period_start=&period_end=&employee_no=` | **`payroll` level** — the most personal reading this system produces about anybody. Each measure carries `value: null` with a **reason** where it could not be measured, its `source`, and the `basis` it was computed over. `score` is null below `kpi.min_measures`, and the weights run over the **measured** measures only, so a person whose data does not exist is not penalised for it (D261) |
| GET | `/kpi` (since `0214`) | live through `kpi_board(from, to, employee_no?)` — **payroll level**, 403 otherwise, 404 for an unknown employee. Four measures: `daily_log` (*Laporan harian terisi*) joins the three. The dadakan share is in `notes`, never in `score` (D372) |
| GET | `/work-log?from=&to=&employee_no=` | `v_work_log`: HRD and payroll read everybody's lines, anybody else their own (D371) |
| POST | `/work-log` | `log_work` — `{summary, progress, task_no?, item_id?, requested_by?, hours?, entry_id?, work_date?}`. **The caller's own log, any day within `hr.work_log_window_days`** (D428; `work_date` null = today, or the line's own day when changing it): 403 `no_employee_link`; 422 `summary_required`, `unknown_progress`, `hours_invalid`, `requested_by_required` (dadakan), `task_or_item`, `date_out_of_range`; 403 `task_not_yours`; 404 an item not the caller's; 409 `task_closed` (cancelled, or a day after it was closed), `item_closed`, `already_logged` (one line per task or item per day), `already_promoted` |
| DELETE | `/work-log/{id}` | `remove_work_log` — own line, any day: 409 `already_promoted`; 404 for anybody else's |
| GET | `/work-items?employee_no=` | `v_work_items`: a person's own long-running items with `entries` and `last_date`; HRD and payroll read anybody's (D428) |
| POST | `/work-items` | `save_work_item` — `{item_id?, title?, status?}`: new (title) or a change of title or status (`aktif`/`selesai`/`dihentikan`; closing dates it). Own only: 403 `no_employee_link`; 422 `title_required`, `title_too_long`, `unknown_status`; 409 `title_taken`; 404 anybody else's |
| POST | `/work-week-notes` | `save_work_week_note` — `{week_start, summary, item_id?, task_no?}`: the caller's summary of a week (a Monday) for one row; neither key = dadakan / lainnya; empty clears it. 422 `not_monday`, `date_out_of_range`, `task_or_item`; 404 an item or task not the caller's |
| GET | `/work-week?employee_no=&week_start=` | `work_week` — seven days from a Monday (`works`, `rest`, `holiday`, `mark_kind`, `mark_reason`), the week's summaries, and `mine`. HRD and payroll anybody's, the person their own; 403 otherwise; 400 not a Monday |
| POST | `/work-log/{id}/promote` | `promote_work_log` — HRD (`hrd.create`): `{due_date, goal_no?}` makes a dadakan line a task for the same person, received and started when the line was written; 409 `not_dadakan`, `already_promoted` |
| GET | `/work-log/roster?date=` | `work_log_roster` — HRD or payroll: every office account, entries split planned (task or item)/dadakan, hours, whether the day was owed; a line counts once written or touched on or after its day (D428) |
| GET | `/work-evidence?employee_no=&from=&to=` | `work_evidence` — the PA's page (D372): HRD and payroll about anybody, the person about themselves; 403 otherwise |
| GET | `/backlog?include_closed=` | **Daftar tunggu (0220, D381).** `list_backlog()`: proposals first, then the open list by `position`, then (with `include_closed`) what was assigned or removed. HRD reads all; anybody with an employee link reads the open list and **their own** proposals; 403 otherwise. An item has **no person and no due date** — it is in nobody's KPI |
| POST | `/backlog` | `save_backlog_item` — `{title, deliverable?, detail?, unit?, goal_no?, item_no?}`. HRD (`hrd.create`): new item joins the **bottom** of the list. Anybody else with an employee link: a **proposal** (`PROPOSED`), and HRD write/admin get a bell notice. A proposal may be changed by its author until answered. `unit` (bidang) is a filter label, never an assignee. 422 `title_required`, `unknown_goal`; 409 `goal_closed`, `backlog_closed`; 403 `not_permitted` |
| POST | `/backlog/{item_no}/accept` | `accept_backlog_item` — HRD: a proposal joins the bottom of the list; its author is told. 409 `not_a_proposal` |
| POST | `/backlog/{item_no}/drop` | `drop_backlog_item` — `{reason}`. HRD for any waiting item (**422 `reason_required`**); the author may withdraw their own proposal without one. A dropped proposal tells its author why |
| PUT | `/backlog/order` | `rank_backlog` — `{item_nos[]}`, **every open item, next first**. 409 `order_stale`, `noop` when unchanged — the `rank_goals` rule |
| POST | `/backlog/{item_no}/assign` | `assign_backlog_item` — HRD (`hrd.create`): `{assignee_no, due_date, chase_date?}` — **one person** — writes the task through `assign_task` (goal, deliverable and detail carried; the person is notified by the 0215 trigger). 409 `not_open` for a proposal or an item already assigned/removed; 422 `due_required`; any `assign_task` refusal passes through |
| POST | `/backlog/attach` | **Kandidat & sasaran dari daftar tunggu (0241, D393).** `attach_backlog_to_goal` — `{item_nos[], goal_no}`: open waiting items become parts of an open goal or a candidate (they stay on the list until assigned). HRD at update or `approve_funds`. 422 `items_required`; 409 `goal_closed`, `not_waiting` (with `items`); 404 unknown goal; 403 `not_permitted` |
| GET | `/goals/candidates` | `list_candidate_goals()`: undecided candidates by decide-by — `goal_no`, `title`, `outcome`, `detail`, owner, `target_date`, `starts_month`, `decide_by`, `days_to_decide`, `created_by_name`, `items` and `item_titles` (waiting parts). HRD read or `approve_funds`; anybody else 403. `list_goals()` never returns a candidate |
| POST | `/goals/candidates` | `save_candidate_goal` — `{goal_no?, title, outcome, owner_no, target_date, decide_by, starts_month?, detail?}`; `starts_month` is cut to the 1st. HRD at update or `approve_funds`. 422 `title_required`, `outcome_required`, `target_required`, `decide_by_required`, `decide_after_target`, `decide_in_past` (new only); 409 `not_a_candidate`, `employee_left`; 403 `not_permitted` |
| POST | `/goals/{goal_no}/decide` | `decide_candidate_goal` — `{run, rank?, note?}`. **Run**: OPEN at `rank` (clamped to 1…n+1, default last), the goals from there move down one, the owner gets bell `goal.run`. **Not going ahead**: 422 `reason_required`; `CANCELLED` with the reason as its closing note, its PROPOSED/OPEN waiting items `DROPPED` (*Kandidat … tidak jadi: …*), returns `items_removed`. 409 `not_a_candidate` |
| GET | `/tasks/{task_no}/plan` | **Rencana per hari (0230, D384).** `task_plan()`: every day from today (or the first planned day) to the due date — `plan_date`, `target`, `works` (a working day for the holder, `works_on`), `editable` (holder, open task, today..due). A closed task returns only days with a target. The holder and HRD read it; anybody else 404 |
| PUT | `/tasks/{task_no}/plan/{date}` | `save_task_plan` — `{target}`; empty clears (target null, no DELETE). **Holder only** (403 `not_yours`); 422 `past_day`, `after_due`, `target_too_long` (500); 409 `task_closed`; `noop` when unchanged |
| GET | `/me/plan?date=` | `my_plan()`: the reader's targets for a day (today by default) across their tasks — what *Hari ini* logs against |
| GET | `/contributions/rolls?month=` | every computed scheme for a month, name by name — **readable by HRD, payroll and accounting**, because auditing the invoice against the roll is accounting's job (owner, D259). Member numbers come back **masked**; revealing one is a separate, logged act (D196) |
| GET | `/contributions/rolls/{scheme}?month=` | one scheme: the roll, the rate in force, last month's total, and who joined or left. `rate: null` where no version covers the month — and the screens print no figure rather than an invoice of nil |
| GET | `/enrolments` | `?employee_no=&scheme=`. Ended rows included: *was he covered in July* is the question the register exists to answer |
| POST | `/enrolments` | `{employee_no, scheme, member_no?, enrolled_on, declared_base?, note?}` — **HRD's act**. 422 without a date, or before the person joined. **409 `already_enrolled`** on a second open row for the same person and scheme: two would make *is he covered* ambiguous. `declared_base` is the wage BPJS was registered against where it differs from what is actually paid, which is common and is the gap the field exists to make visible |
| POST | `/enrolments/{id}/end` | `{ended_on, reason}`. The row **stays**. **422 without a reason** — that sentence is what accounting reads next month when the name is still on the invoice |
| GET | `/contribution-rates` | the dated percentages, newest first, each carrying `confirmed`: false marks a figure this system chose as a stand-in rather than one somebody checked (Q49) |
| POST | `/contribution-rates` | a new dated version. **`it` at `write`, not `payroll`** — the same split as the pay rule book (D193): one number here moves every payslip and every invoice at once. 409 unless it starts after the current version — last month's contribution is computed with last month's rate |
| GET | `/contributions/audit?month=` | **accounting's** side: the invoices, each with the schemes it pays, what the roll says they should come to, and what actually left. Grouped by **invoice, not by scheme** — one BPJS TK bill covers JHT, JP, JKK and JKM, and auditing per scheme produced four red rows describing one healthy payment (F80). `expected: null` where any scheme on the invoice has no rate: a sum missing one of its parts is worse than no sum |
| POST | `/day-marks/{id}/surat-dokter` | link an uploaded letter to a day marked `sick`. **This is what makes the day paid** (D144), and it may arrive days later — nothing is recomputed, because nothing was stored |
| DELETE | `/day-marks/{id}` | the holiday was the Tuesday, not the Monday. Audited like any other act |
| GET | `/allowance-withholdings` | `?employee_no=&from=&to=`. Restored rows included — the list is the record |
| POST | `/allowance-withholdings` | `{employee_no, work_date, reason}` — HRD saying one person does not get one day's tunjangan (D250). **422 without a reason.** **409 inside an APPROVED run**: that figure has been signed, and the correction is an adjustment on the next run. Deliberately **not** a day mark: a mark says what the day *was*, and WFH is a worked day with a right timesheet and no allowance |
| POST | `/allowance-withholdings/{id}/restore` | puts it back. The row **stays**, with `restored_by` and its own reason — restoring is a second decision, not an erasure, so *why was this not paid* survives somebody changing their mind (A5). `noop` when it is already restored |
| GET | `/files` · `/files/{employee_no}` | Berkas 201 as a **checklist**: every required kind listed whether or not anything is filed, with what is missing and what expires (D177) |
| POST | `/files/{employee_no}/documents` | 422 when neither a scan nor a number is given — a number with no scan is still a record. **422 `extracted_without_file`** when the number claims to have been read from a scan that is not attached (D199) |
| POST | `/files/documents/{id}/reveal` | the real identity number, for one document, for one person, once. `hrd` module. **Writes an audit row** — actor, whose document, which kind, never the number (D197). The list never carries the number at all, so this is the only road to it (D196); there is no batch form, deliberately — *reveal every KTP* is not a request this API knows how to make |

**Masking.** `GET /files` and `GET /files/{employee_no}` return
`doc_no_masked`, `doc_no_length` and `doc_no_length_ok` for the kinds in
`SENSITIVE_DOC_KINDS` (KTP, KK, NPWP, BPJS) and **omit `doc_no` entirely**;
every other kind carries its number in the clear (D195, D198). The mask is
server-side: a payload that carried the number and a screen that hid it would
make the reveal log record a click.
| GET | `/leave/balances` | entitlement − marked − approved-not-yet-taken, computed on read |
| GET | `/leave` · POST `/leave` | asking. 409 on an overlapping request for the same person; never refused for exceeding the entitlement (D144) |
| POST | `/leave/{request_no}/decide` | approving **writes the day marks** and reports which days were skipped because they already carried one; rejecting without a reason is 422 (D178) |
| GET | `/overtime` | waiting claims first |
| POST | `/overtime` | claim hours against a day. 409 if a live claim already exists for it |
| GET | `/overtime` | every sheet with its lines, its stage and the paper behind it. Anything still waiting comes first |
| GET | `/overtime/{sheet_no}` | one sheet in full |
| POST | `/overtime` | open a sheet: `{kind: "production" \| "staff", work_date, purpose}`. The kind decides who has to sign, which is not a detail to discover at the end (D146) |
| POST | `/overtime/{sheet_no}/lines` | add a name: `{employee_no, hours, task}` plus, on a production sheet, `{wo_no, stage, qty_done}` — the production report for that night (D147). 409 once the sheet has been checked: a new name belongs on a new sheet, or the signature no longer points at what was signed |
| POST | `/overtime/{sheet_no}/document` | link the paper — `Surat Lembur` for production, `Laporan Lembur` (the screenshot) for staff |
| POST | `/overtime/{sheet_no}/decide` | `{step: "hrd" \| "leader", approved, reason?}`. **Production** takes both: `hrd` needs `hrd.update`, `leader` needs `approve_overtime`, is 409 before HRD, and **422 while no surat lembur is attached**. **Staff** takes `hrd` alone — `leader` on a staff sheet is 422 — and the sheet is already paid, so `approved: false` is what HRD's decision actually does, and it needs a sentence (D146) |
| POST | `/overtime/self` | **the person's own ask** (0165, 0189): `{work_date, hours, deliverable, result_note?, task?}`. No grant — the caller's linked employee. **`deliverable` is required**, `result_note` may follow; today is allowed, tomorrow is 422; one live ask per night (a declined one frees it). Waits for HRD or leadership — **not paid by default** (D333) |
| POST | `/overtime/self/{sheet_no}/result` | the result, written after the work, while the ask is undecided. Someone else's sheet is 404 |
| GET | `/overtime/self/queue` | every ask with name, deliverable, result, stage and who decided in which capacity — `self_overtime_queue()`, to `hrd.read` or `approve_overtime` only; `mine` marks the caller's own |
| POST | `/overtime/self/{sheet_no}/decide` | `{approved, note?, as?: "hrd" \| "leader"}`. `hrd.update` **or** `approve_overtime` — either, once. 403 `own_overtime` on one's own; 422 `result_required` to approve with no result; 422 `reason_required` to decline without a note. `/overtime/{sheet_no}/decide` on an ask is routed here in the capacity its `step` names |
| GET | `/payroll` | runs, newest period first |
| GET | `/payroll/{run_no}` | the run with every line computed on read |
| POST | `/payroll` | open a run for a period: `{period_start, period_end, note?, pay_group?, components?, components_note?}`. `pay_group` is `weekly` (daily and hourly wages), `monthly` (salaries), `all` (default) or `custom` (nobody until added); opening writes the run's people (D370). **409 `period_overlaps`** when a run of the same group already covers any of those dates, or when every person in the group is already paid for them by another run (anybody another group's run pays is written onto this one *not included*, that run named). 422 when a component is switched off without `components_note` |
| GET | `/payroll/{run_no}/members` | everybody the run was opened for, on it or not — `included`, their own `components` switches, `note`, and `auto` for rows written by opening the run (somebody another run already pays is written *not included*, with that run named) |
| POST | `/payroll/{run_no}/members` | `{employee_no, included, components?, note?}` — `payroll.run`. **422 `reason_required`** to take somebody off or switch a component off for them (the sentence is printed on the slip). **409 `paid_elsewhere`** to put somebody on whom another run already pays for one of the same days. **409 `run_not_draft`** once the run is signed |
| POST | `/payroll/{run_no}/components` | `{components, note?}` — the run's switches: `base`, `allowance`, `overtime`, `absence` (alpa off a salary), `late`, `undertime`, `contributions`; an absent key is on. A person's own switches override the run's. Each line lists what is off in `components_off`, with what it would have been. 422 without `note` when anything is off; 409 once signed |
| POST | `/payroll/{run_no}/approve` | requires `approve_funds`. **422 while any day in the period is still unread** (D139) |
| POST | `/payroll/generate` | `{period_start, period_end, pay_group, hold: [{employee_no, note}], note?, adjust?: [{employee_no, kind, amount, reason}]}` — the generate sheet's one button (D373): opens the run for the group and holds everybody left unticked, each with a sentence, **all or nothing**. 422 `reason_required` for a hold without a note; 422 `nobody_selected` when the holds leave nobody (and nothing is opened); 409 `period_overlaps` when another run already pays everybody, naming it. A second generate of the same group over the same days pays only whoever the first did not |
| GET | `/payroll/retention?employee_no=` | retensi per person (D388): `held`, `released`, `balance` (signed runs), `in_draft`. **HRD only** — empty for an account without `hrd.read`/`payroll.read`. A release (`retention_release`) is refused above the balance (`release_exceeds_balance`); retensi is always a deduction (`retention_is_deduction`) |
| GET/PUT | `/payroll/deduction-defaults` | the monthly defaults (D389): `[{kind: retention\|bpjs_tk\|bpjs_kes, amount}]`; PUT `{kind, amount ≥ 0}` — `hrd.update`. **HRD only** |
| GET/PUT | `/employees/{no}/deductions` | a person's own monthly amounts over the default; PUT `{kind, amount \| null}` (null = follow the default) — `hrd.update` |
| GET | `/payroll/deductions-due?from=&to=` | who owes which default in a period (`deduction_defaults_for`): salaried people employed in a month whose last day falls in the period, once per month; skips a BPJS default for an enrolment in that scheme. A day wage appears only with an amount HRD set for them (0254, D411). The generate sheet starts from it |
| POST | `/employees/{no}/presence` | *hadir tanpa tap* (D394): `{dates: date[], reason}` — a salaried working day with no tap and no mark is paid only once confirmed; past days only; a day already confirmed is skipped (`confirmed` = how many were new) — `hrd.update` |
| DELETE | `/employees/{no}/presence/{date}` | withdraw a confirmation, `{reason}`; the day is held again — `hrd.update` |
| GET/PUT | `/attendance/exemptions` | who is *tidak wajib absensi* now (`[{employee_no, full_name, reason, starts_on, by_name, at}]`); PUT `{employee_no, exempt, reason}` — on, or off from today on — `hrd.update`. **HRD only** |
| POST | `/employees/{no}/overtime/{date}` | approve a night's overtime from the payroll (D395, D396): `{from_minutes?, until_minutes?, reason}` — defaults the schedule's end and the last tap; hours derived by the clock (`ot_segments`); `{hours}` alone only when the day has no clock; `time_required` when neither; `conflict already_claimed` while a live line for that night exists on any sheet — `hrd.update` |
| GET | `/employees/{no}/overtime/{date}/preview?from=&until=` | what approving would pay, range by range: `[{from_minutes, until_minutes, seg_from, seg_until, hours, multiplier, hourly, amount}]` (`overtime_preview`) — **HRD/payroll only** |
| PUT | `/employees/{no}/days/{date}/break` | *istirahat tidak dipotong* (D398): `{keep, reason}` — the day's hours get the break back, the overtime break and a rest day's lunch are kept; undone with a reason — `hrd.update` |
| GET/PUT | `/attendance/presence-pay` | who is *dibayar per kehadiran* now (D409) — `[{employee_no, full_name, reason, starts_on, by_name, at}]` (`presence_pay_list`); PUT `{employee_no, on, reason, starts_on?}` — on, or off from today on; `conflict monthly` for a salary — `hrd.update`. Line field `presence_paid`, day field `presence_paid` |
| DELETE | `/scans/{id}` | any tap (D398; any source since D410), `{reason}` — moved to `voided_scans` with who/when/why — `hrd.update` |
| PATCH | `/scans/{id}` | change a tap (D410): `{work_date, time, kind \| null, reason}` (`edit_scan`) — it becomes HRD's (`source = manual`); the old time/kind/source/reason kept in `scan_edits`; `conflict unchanged \| already_recorded` — `hrd.update` |
| GET | `/employees/{no}/days/scans?from=&to=` | every tap: `[{id, work_date, at, source, kind, reason, edited_from}]` (`person_day_scans`) — **HRD/payroll only** |
| PUT | `/overtime/{sheet_no}/times` | change an evening HRD approved (D410): `{from_minutes, until_minutes, reason}` (`revise_day_overtime`) — the old sheet off (*Diubah: …*) and a new one approved in one transaction; `{sheet_no, hours, replaced}`; day field `from_minutes`/`until_minutes` (`person_day_overtime_times`) — `hrd.update` |
| GET | `/employees/{no}/days/extras?from=&to=` | `[{kind: break_kept\|manual_scan, id, work_date, at, reason}]` (`person_day_extras`) — **HRD/payroll only** |
| — | payroll line fields | `early_minutes`, `early_days`, `early_priced`, `early_deduction` beside the late ones (D398): minutes before the weekday's end, taken when the rule book's `early_leave_mode` is `pro_rata`; per day `early_minutes` and `break_kept` |
| POST | `/overtime/{sheet_no}/withdraw` | `{reason}` — turns an HRD staff sheet off (`paid = false`, the reason kept); `conflict not_hrd_session` for a production sheet or an ask — `hrd.update` |
| GET | `/employees/{no}/overtime?from=&to=` | each night's line on any sheet: `{sheet_no, work_date, kind, via, stage, payable, hours, reason}` (`person_day_overtime`) — **HRD/payroll only** |
| GET | `/employees/{no}/standing?from=&to=` | one person as HRD reads them (D388): days present, unpaid (alpa), late minutes/days, sick/leave paid, allowance withheld, unread, leave entitlement/taken/remaining, retensi balance. **HRD only** |
| GET | `/employees/{no}/day-edits?from=&to=` | the marks and withheld allowances of a person's days, for the payroll drawer's day editor (D388) |
| GET | `/payroll/paid-elsewhere?from=&to=` | who another run already pays for days of the period, and which run — the sheet greys them out before anything is generated |
| GET | `/employees/pay-preview?pay_basis=&base_rate=&allowance_rate=&daily_hours=&schedule_code=&unit=&on=` | what the employee form shows before anything is saved (D386, `ops_hr.pay_preview`): the month read, its working days for this person, `daily_rate`, `allowance_daily`, `hourly` (+ `hourly_basis`) and `monthly_total`. **`allowance_rate` is in the pay's own unit** — a month for `monthly`, a day for `daily`/`hourly` |
| GET | `/payroll/period?from=&to=&pay_group=` | the same figures for **any** period, run or no run — the week slider reads this with `pay_group=weekly` (D158, D370). `opened:false` and an empty `run_no` where nothing has been opened for that group; `fresh=true` always computes everybody in the group from the days, run or not (the generate sheet, D373). Each line carries `daily_rate`, `absence_deduction`, `additions_total`, `deductions_total` and each day its `late_minutes`; the header carries `additions_total`, `deductions_total`, `take_home_total` |
| GET | `/pay-rules` | every dated version, newest first, with the one in force marked. **`payroll` at `read`** — HRD reads the book. Since M46 a version also carries `hourly_basis` (company or statutory), `effective_days_per_year`, `hourly_includes_allowance`, `day_starts_minutes`, `late_grace_minutes` and `late_forfeits_allowance` (D249–D251) |
| POST | `/pay-rules` | writes the **next** version. **`it` at `write`, not `payroll`** — HRD reads the rules, IT changes them (owner, D193), so the people whose pay these rules compute are not the people who can change them alone. 422 in the past or before the latest version; 409 inside an existing run's period (D173) |
| POST | `/pay-rules/preview` | applies a proposed book to a real period and returns only the lines that move. Nothing is saved (D175) |
| GET | `/payroll/{run_no}/adjustments` | what was added or taken off by hand, each with its reason (D155) |
| POST | `/payroll/{run_no}/adjustments` | 422 without a reason; **403 once the run leaves `DRAFT`** |
| DELETE | `/payroll/{run_no}/adjustments/{id}` | same rule — an approved run is not edited |
| POST | `/overtime/{sheet_no}/import-form` | reads the company's own *FORM LEMBUR* export: `NO · NAMA · DESCRIPTION · GAJI · JAM · TTD` (D154) |

A payroll line now says what the paid days are made of — `days_present`,
`days_sick_paid`, `days_leave_paid`, `days_unpaid` — because a single total is
the one an employee argues with (D144). It also carries `days[]`: one entry per
day of the period with in, out, hours, overtime, the mark and **whether the day
was counted**, which is what the payslip's weekly recap prints (D156), plus
`late_minutes` as evidence — never as a deduction, because what a minute costs
has not been stated (Q41).

Writes need `hrd.create` / `hrd.update`; payroll needs `payroll.read` /
`payroll.run`; the two decisions need authorities, which no module level
implies (D24).

Three refusals are the point of this service:

```jsonc
// POST /payroll/pyr-26-09-11_01/approve
{ "error": { "code": "open_days", "status": 422,
  "message": "25 day(s) in this period are still unread — the machine left them
              incomplete and nobody has said what happened." } }

// POST /overtime/lbr-26-09-11_01/decide  {"step":"leader","approved":true}
{ "error": { "code": "surat_required", "status": 422,
  "message": "Surat lembur belum dilampirkan. Pimpinan menandatangani suratnya
              — tanpa itu yang disetujui hanya angka." } }

// POST /attendance/import  →  200, with a question attached
{ "data": { "added": 4, "duplicates": 1, "unknown": [ { "ref": "999", "count": 1 } ] } }

// POST /overtime/lbr-26-09-11_01/import-form  →  200, same shape, by name
{ "data": { "added": 3, "skipped": 1, "unknown": [ "Wahyu Pratama" ] } }

// POST /payroll/pyr-26-09-06_01/adjustments  {"kind":"late","amount":-45000}
{ "error": { "code": "reason_required", "status": 422,
  "message": "Potongan harus punya alasan — kalimatnya dicetak di slip gaji." } }
```

Events: `hr.payroll.approved`, `hr.overtime.approved` (emitted on the second
signature, not the first), and in Phase 2 `hr.attendance.imported`
(so the workshop supervisor's chat gets the day's unreadable list without
anybody opening the app).

## `marketing` — the Package programme

The ninth service (D183). Two funnels joined where an agent agrees.

| Method | Path | Notes |
|---|---|---|
| GET | `/markets` | country → region → city → local label, with each market's currency, time zone and language (D187) |
| GET | `/properties?scope=` | `scope` is a **prefix of the market code**: `AU`, `AU-QLD-GOLDCOAST`, or one district |
| GET | `/pipeline/metrics?scope=&level=` | the funnel by **property**; the scrape → enrichment gap grouped at `country`, `city` or `area`, with the currencies each group spans |
| GET | `/pipeline/queue?scope=` | past the seven-day line first, then due today — both **derived** from the sent date (D183) — each row carrying the agent's local time |
| PUT | `/properties/{ref}/agents/{id}/stage` | stamps the sent date on the first message and the reply date on any answer. **422 on `DEAL` without an onboarded rep** (D185) |
| POST | `/properties/{ref}/agents/{id}/move-on` | recycle this agent **and** message the next, in one act. Reason required |
| POST | `/properties/{ref}/agents/{id}/onboard` | the agent said yes: creates the representative with a commission rate. 409 if already onboarded; 422 outside 0–20% |
| PUT | `/properties/{ref}/validate` | a person agrees with the enrichment's score (D184) |
| GET | `/reps` | each with their referrals, the value won, and commission earned vs unpaid |
| POST | `/reps/{rep_no}/referrals` | an owner they introduced |
| PUT | `/referrals/{no}/status` | **422 on `WON`** without a project code and a contract value (D186) |
| GET | `/scrape` · POST `/scrape/import` | what the map scrape found. A row already here is skipped; a row naming a market nobody has defined is **reported, not created** (D187) |
| POST | `/scrape/{id}/promote` | becomes a property, `validated: false` until a person says otherwise |

Events: `marketing.agent.deal`, `marketing.rep.onboarded` — the two moments
somebody outside the module needs to know about.

## `production`

| Method | Path | Notes |
|---|---|---|
| GET | `/stages` | the seven, seeded and ordered (Q35) |
| GET | `/products` | `?include_inactive=1`. Each with its components priced and a material cost per unit — computed on read (D149) |
| GET | `/products/{product_code}` | one product with its bill of material — **at the draft revision where one is open, otherwise the newest released one**. Carries `viewing_rev`, `current_rev`, `draft_rev`, the revision history, and `draft_diff`: what the draft changes, **derived from the same component list** rather than fetched beside it (D256, F77) |
| POST | `/products/{product_code}/drawings` | link a `Gambar Kerja` or `Gambar Jadi`. A revision is a new file against the same product, never an edit (D150) |
| POST | `/products` | create or update by code, including `length_mm`/`width_mm`/`height_mm`. The **code is set once**: it is on the drawing, the work order and every BOM that references it |
| POST | `/products/{product_code}/components` | add or change a component: `{kind: "material" \| "product", ref_code, qty, uom, waste_percent}`. Lands on the **draft**, and **opens one as a copy of the released revision** if none exists (D256). **409 `revision_released`** on a line belonging to a released revision — refused rather than silently redirected, because somebody who opened rev 1 and typed into it means rev 1. **422 `bom_cycle`** where the component would close a loop **anywhere in the chain**, not only against itself, with the message naming where it closes (D257). 409 on a duplicate ref — change the quantity rather than adding a second row. The ref is **not** validated against the catalogue: a workshop knows it needs a steel frame before procurement has a code for one, and the screen shows unresolved codes plainly (A6) **Since `0182` (D324):** `part` — the *komponen* (Kaki-kaki, Top) — and `rate_code`, the BOM rate list entry the line follows. A line is one material **for one part**, so kayu mindi for the legs and for the top are two lines, and the 409 `already_on_bom` is per material per part. With `rate_code` and no `ref_code`, the material is worked out by the seam: the item the rate stands for, else the rate's own `RT-` code. A labour line may take its name and rate from a labour rate. **422 `unknown_rate`**, **422 `rate_on_sub_assembly`** |
| GET | `/bom-rates` | `listBomRates` (`0182`, D324). The estimator's price list a BOM is costed from — kayu per grade, other material, finishing, labour, packing — apart from the items database, which holds what procurement paid. `?include_inactive=1`. Each with its linked item's name and `used_by`: how many products' current BOMs (the draft, else the newest release) follow it |
| POST | `/bom-rates` | `saveBomRate` — `ops_prod.save_bom_rate`, behind `production.update`. `code` absent adds (`RT-0001`, set once); named, updates in full. **422** `name_required`, `unknown_group`, `uom_required`, `rate_required`, `negative_rate`, `no_such_item`; **409 `rate_name_taken`** — two active rates with one name are two prices for one thing. A changed figure moves every draft that follows it and no released revision. Retired (`active: false`), never deleted |
| POST | `/api/production/bom/suggest` | `suggestBom` — a server route, not PostgREST, because the model key and the Drive key cannot be in a browser. `{product_code, attachment_id?}`: the newest gambar kerja (or the one named) is fetched from Drive as the service account **after** the product, its drawing link and the attachment have been read as the person (RLS), and sent to the configured model with the active rate list **without figures**. Answers a `BomSuggestion` and **writes nothing** (D200): the estimator adds the lines they keep through `components`. Rates come from the list, never the model; a code the model invents is dropped to unmatched. **401**, **403** without `production.update`, **404** `product_not_found`, **422** `no_drawing` / `not_on_drive`, **413** too large, **415** not an image or PDF, **501** `llm_not_configured` / `drive_not_configured`, **502** `llm_failed` / `llm_unreadable`. In the sandbox the lines are worked out from the product's size instead and marked `source: "sandbox"` |
| DELETE | `/products/{product_code}/components/{id}` | audited like any other act — the BOM is what a purchase request gets built from. **409 `revision_released`** on a released line |
| POST | `/products/{product_code}/bom/release` | `{note}` — freezes the open draft. **422** without a note, on an empty revision, or on one identical to its predecessor: a version number for nothing is noise in a history somebody later has to read. 409 when no draft is open |
| GET | `/products/{product_code}/bom/revisions` | every revision, newest first, each with its component count, who released it, and how many work orders are pinned to it |
| GET | `/products/{product_code}/bom/diff?from=&to=` | what changed, line by line, computed from the two component lists rather than from an edit log (A3). Defaults to *the open draft against the newest released revision* |
| GET | `/products/{product_code}/materials?qty=12&rev=2` | what a run of that size needs, **walked through the sub-assemblies** down to purchasable things (D257) — waste compounding at every level, one line per material with every route it arrived by, the sub-assemblies it passed through listed apart, and the ones with no released BOM named as `unexploded` rather than dropped. Carries the typed `labour_cost` and `labour_total` (D239), and `cycle` where a product contains itself. A work order passes **its own pinned revision**; without `rev` the answer comes from the draft or the current released one (D256) |
| POST | `/products/{product_code}/labour` | `{labour_cost, note}` — the workshop's own time on one unit, **typed by a person**. **422 without a note**: a labour cost with no working behind it cannot be checked or updated, and it is the figure that reaches a quoted price. Null clears it back to *nobody has worked this out*, which is not the same as zero (D239) |
| POST | `/work-orders/{wo_no}/bom/repin` | `{reason}` — move an open order onto the newest released revision. A decision, not a refresh: it changes what the job's real spend is measured against, so it carries a reason and an audit row. **409 `already_started`** once anything has been built, because at that point the old list is what was actually consumed; `noop` when it is already there |
| GET | `/work-orders` | `?include_done=1`. **Late first, then by due date** — the board's job is to put the thing somebody has to deal with at the top |
| GET | `/work-orders/{wo_no}` | the order with per-stage progress, `current_stage`, `percent`, `days_left`, `late`, and the warnings in words. `stages` holds **only the stages on this order's route** — a stage the route does not contain is absent, not zero (D254). Also `at_vendor`, `days_at_vendor`, `subcon_overdue` and `goods_on_site`, all derived |
| POST | `/work-orders/{wo_no}/subcon/send` | `{vendor_id, expected_back?, note?}` — the goods go out to the vendor who builds them. 422 on an `IN_HOUSE` order (change the route, do not bolt a send date onto an order that says it is built here); 409 if it is already there. `expected_back` is the vendor's **promise** and prints with a `±` |
| POST | `/work-orders/{wo_no}/subcon/receive` | `{returned_on?, note?}` — the goods are back, and the stages on the route open up. 409 if it was never sent; `noop` if it is already back; 422 if the return date precedes the send date |
| POST | `/work-orders` | `{item_name, qty, uom, due_date, project_code?, route?}`. **422 with no due date**: an order that cannot be late is one nobody can tell is late. `route` is `IN_HOUSE` (default) or `SUBCON` — chosen, never inferred (D254) |
| GET | `/work-orders/{wo_no}/materials` | what the whole run needs, waste included — the list a PR gets built from (D151). Carries `material_status` — `no_plan`, `waiting`, `ready` (*material ready*: everything still to be issued is on the rack) or `issued` — and per line `short`, computed on read from the shared rack; nothing reserves stock for one order yet (D312) |
| GET | `/work-orders/{wo_no}/progress` | every entry, newest first — including the ones a signed lembur sheet posted |
| POST | `/work-orders/{wo_no}/progress` | `{stage, qty, work_date, worked_by?, note?, source?, source_ref?}`. Append-only; a correction is a **negative qty with a note**. 422 over the ordered quantity; a stage ahead of the previous one is accepted and **warned about** (A6). **422 `stage_not_on_route`** for a stage this order's route does not contain, and **409 `still_at_vendor` / `not_sent_yet`** when the goods are not in the building — the one place production refuses rather than warns, because that refusal is about a place rather than a number (D255). Idempotent on `(source_ref, wo, stage)` |
| POST | `/work-orders/{wo_no}/close` | 422 with no reason when the quantity is not finished |
| GET | `/trail/{no}` | `jobTrail` (`0171`, D312). **Any number** — project code, JO, PR, PO, receiving report, surat jalan, **or an item code** (D313: that item's own life — catalogue, the BOM revisions that call for it, PR/PO lines incl. merged duplicates, receipts, every stock move, the JOs it served) — opens the whole project, in time order: request → order → receipt → stock in → issue to the JO → progress → finished goods → surat jalan → BAST. Follows the keys already on the rows (`po_lines.pr_line_id`, `pr_lines.source_wo_no`, `receipts.*_line_id`, `stock_moves.ref_no`, `product_moves.wo_no`); each part only for a reader of its module, the rest named in `hidden`. `unlinked_purchase_lines` counts the project's purchase lines that name no JO. 404 on a number that is none of those |

Writes need `production.update` — **except** an entry whose `source` is
`overtime_sheet`, which the `approve_overtime` authority may write, because
that posting is the consequence of the signature on the sheet and the signature
is its authority (D147).

Events: `production.work_order.closed`.

### Desain — the drafters' queue, live (P6, 0226)

M30's queue (D179) on the database. A task is for a **design item** (by
`item_no`, D379) or a **catalogue product** with no project (by
`product_code`), one per drawing kind. Read by whoever works on a design
(`may_design`); taken on, uploaded and released by the drafters
(`production.update`); raised, asked and answered by either.

| Method | Path | Notes |
|---|---|---|
| GET | `/design-tasks` | `v_design_task` + `v_design_revision` + `v_design_question`: status **read** (TANYA · RILIS · DIGAMBAR · BELUM), `released_rev`, `latest_rev`, `ahead_of_release`, `is_blocked`, the item's client/project/collection/room, `needed_by` (task date, open work orders, the live project's target — F51) and `days_left`. Queue order: blocked → ahead of release → undrawn → by date |
| GET | `/design-gaps` | `v_design_gap`: products on an open work order or a live order line with no task (per kind), and design items approved, quoted or ordered with no working-drawing task |
| POST | `/design-tasks` | `{kind, item_no?, product_code?, assignee?, due_date?, note?}` — `create_design_task`. 422 `nothing_to_draw`, `bad_kind`, `item_dropped`; 404 item/product; 409 `task_exists`. Idempotent by key |
| POST | `/design-tasks/{no}/assign` | `{assignee, due_date?}` — free text: a freelance drafter is an answer (D264). Drafters only |
| POST | `/design-tasks/{no}/revisions` | `{rev, attachment_id, note?, release?}` — `add_design_revision`: **a revision is a file** already filed on the item (`design_item`) or the product (`product`); 422 `file_required`, `file_not_on_task`, `rev_required`; 409 `rev_exists`; `release` refused while a question is open (403 `question_open`) |
| POST | `/design-tasks/{no}/revisions/{rev}/release` | `release_design_revision`. 409 `already_released`; 403 `question_open` |
| POST | `/design-tasks/{no}/questions` | `{asked_of, question}` — holds the release until answered |
| POST | `/design-questions/{id}/answer` | `{answer}` — once (409 `already_answered`) |

### Desain — six boxes per item (Studio Desain S1, 0247/0248, D399–D405)

Replaces the queue above on `/produksi/desain` (its tables stay, unused by the
screen). Every design item has six boxes — `pdf` (a *Gambar Kerja* file), `dwg`
(a *DWG* file, new kind `dwg`, DRAFTING, the item's folder), `render`, `foto`
(a *Gambar Jadi* file), `spec`, `bom` — each **kosong · terisi · tidak_perlu**,
read from the work: a file filed on the item (`design_item` link; **filing
again is the next version**, lettered by filing order, the latest counts,
D399), a spec version, a BOM revision on the item's product. Nothing is
required and nothing refuses for an empty box (D401). Read and written by
`may_design`; the product needs `production.create`.

| Method | Path | Notes |
|---|---|---|
| GET | `/design/projects` | `v_design_project`: live projects plus any with a design, client, item count. No price |
| GET | `/design/boxes?project_code=&item_no=` | `v_design_box`: one row per item × box — `state`, `versions`, `latest_label` (`B`, spec `2`, BOM rev), latest file/by/at/note, `spec_body`, `product_code`, `bom_rev`/`bom_draft_rev`/`bom_cost`, skip note/by/at; `dropped` items excluded from progress by the client |
| GET | `/design/items/{no}/versions` | `v_design_box_version`: every version of every box, oldest first; a file taken off stays listed `removed` and keeps its letter |
| POST | `/documents/links` | `{…, note?}` — the version's note now reaches `attachment_links.note` |
| POST | `/design/items/{no}/spec` | `{body, note?}` — `save_design_spec`: a new version. 422 `spec_empty`; the same text again is **noop** |
| POST | `/design/items/{no}/boxes/{box}/skip` | `{skip, note?}` — `set_design_box_skip`, append-only; *not needed* counts as filled (D403), *needed again* empties it; repeating is **noop**. 422 `unknown_box` |
| POST | `/design/items/{no}/product` | `{product_code?, category?}` — `product_from_design_item` (D400): code defaults to the item number, an existing product is linked; made **inactive** with `design_item_no`, activated by the first order line naming it (trigger on `project_lines`). 409 `already_product`; 403 without `production.create` |

### Desain — a room or an item given out as an HRD task (Studio Desain S2, 0249/0250, D402–D403)

One room (`26003-A-LR`) or item (`26003-A-LR-01`) to one drafter with one due
date, from Design. It **is** an `ops_hr.tasks` row (`ref_kind` `design_room` /
`design_item`), so the bell, Chat, the daily plan and log, *tertahan*, the
Roadmap and the KPI apply. It **closes itself** when every box in its scope is
filled or not needed — triggers on a file linked to the item, a spec, *not
needed*, a BOM revision on its product, and an item dropped from the room —
signed by whoever filled the last box, with a delivered note. A later version
does not reopen it. **Nobody marks it done by hand**: a trigger on
`ops_hr.tasks` refuses the status change (23514 → `invalid`/`constraint`) for
the drafter and for HRD alike; reopening, blocking and moving stay as they are.

| Method | Path | Notes |
|---|---|---|
| GET | `/design/assignments?project_code=` | `design_assignments()` (a definer function: drafters may read the design but not `ops_hr.tasks`): task, scope, ref, assignee, due, status, done_at, blocked reason, `filled`/`total` |
| POST | `/design/assignments` | `{scope: room\|item, ref_no, assignee_no, due_date, note?}` — `assign_design_task` (`may_design`): a new task, or the open one **moved** (another person or date; same person and date is noop). 422 `unknown_scope`, `assignee_unknown` (active employees only), `due_required`, `due_in_past`, `nothing_to_do` (no items), `already_complete`, `item_dropped`; 404 room/item. Answers the project's assignments |
| GET | `/hr/design-task-progress` | `ops_hr.design_task_progress()`: filled/total per design task — HRD and designers see all, a drafter their own. HRD's task list and *Profil → Tugas* show it, with *Buka di Desain* (`/produksi/desain?room=` / `?item=`) and no *done* button |

### Desain — a gallery link per collection (0251, D407)

| Method | Path | Notes |
|---|---|---|
| PUT | `/design/collections/{project}-{code}/gallery` | `{url}` — `set_design_collection_gallery` (`may_design`): a shared Google Photos album link; blank clears it; the same link is **noop**. 422 `bad_url` (not a web address); 404 collection. Read as `v_design_collection.gallery_url` |

## `inventory` — stock and timber

Stock, added M27:

| Method | Path | Notes |
|---|---|---|
| GET | `/stock` | every counted item, whether or not it has ever moved — *we have none* and *nobody ever bought this* lead to opposite actions (D170) |
| GET | `/stock/{item_code}` | movements, which BOMs call for it, what is approved and not yet arrived |
| POST | `/stock/issue` | 200 **with `went_negative: true`** rather than a refusal — the wood is there or it is not (A6, D170) |
| POST | `/stock/return` | material coming back unused |
| POST | `/stock/adjust` | takes the **counted** quantity and a location; stores the difference. 422 without a reason; `outcome: noop` when the count matches (D171) |
| POST | `/stock/transfer` | writes two moves, one per location |
| PUT | `/stock/{item_code}/minimum` | null clears it — *belum ditetapkan* is not zero |
| GET | `/locations` | `?all=1` includes retired ones; the ordinary call is active-only, the same list a count is taken against |
| POST | `/locations` | `{code, name}`. `inventory.update` — the same authority `stock_settings` already answers to (`0157`). **409** on a duplicate code |
| PATCH | `/locations/{code}` | `{name?, is_active?}`. No delete anywhere: a rack once counted against stays addressable in `stock_moves` for ever (A5); `is_active: false` is how it stops being offered |
| POST | `/items` | `registerItem` (`0168`, D309): `{name, name_local?, category_code, base_uom, photo_ids[1..4], location?, counted?, reason?}` — an item registered at the rack, with the floor's own name and **one to four photos** (uploaded first through `documents.upload`, held by the database: a fifth photo link and removing the last one are both refused). An optional count lands as an opname adjustment (D171, needs `inventory.adjust`). **409 `already_catalogued`** on an exact name or floor-name match — count it there |
| PUT | `/items/{code}/local-name` | the floor's name for an item already catalogued; blank clears it |
| GET | `/items/{code}/purchases` | the ledger lines that bought it, merged duplicates included (`item_purchases`, readable with `inventory.read` since `0168`) |
| GET | `/products` | `listProductStock` (`0170`, D311): finished goods, one row per product × customer order line — `ordered`, `produced`, `shipped` (read off the surat jalan, never entered twice), `on_hand`, `overrun` (made beyond the order), `still_owed`, `surplus` (on the rack beyond anything owed), `by_location`, the JOs that made it |
| GET | `/products/{product_code}/ledger` | every move, stored and derived from delivery notes, newest first |
| POST | `/products/moves` | `{product_code, kind: produced\|transfer\|sold\|scrap\|return, qty>0, location, to_location?, wo_no?, project_line_id?, reason?}`. `produced` needs a live JO making that product and takes the order line **from the JO**; `sold`/`scrap`/`return` need a reason; `transfer`/`sold`/`scrap` are refused past the batch's balance at that location (**409 `insufficient`**); `scrap` needs `inventory.adjust` |
| POST | `/products/allocate` | `allocateProduct` (D313): `{product_code, from_line_id (null = stock for nobody), to_line_id, location, qty, reason}` — surplus used for another order line of the same product. **Only the surplus** of the source batch at that location moves (**409 `insufficient`** otherwise); reason required. Two `allocated` moves, out and in |
| POST | `/products/count` | opname on the finished-goods rack: the difference stored with its reason; a matching count writes nothing (D171) |
| PUT | `/products/{product_code}/home` | where its finished goods stand — and where a surat jalan takes them from |
| GET | `/assets/verification` | `listAssetVerification` (`0290`, D447): every asset on the register with its **latest** check (`v_asset_verification`) — `status` is `unverified` until somebody checks it, `location` is where it was found or its recorded place, plus the 2013 `legacy_*` columns and the record photo. `?q=` searches asset no, old code, name, brand, model |
| GET | `/assets/{asset_no}/verification` | `getAssetVerification`: the same row for one asset |
| POST | `/assets/{asset_no}/verifications` | `verifyAsset`: `{result: match\|mismatch\|not_found, condition, location, checks{name,brand,model,qty: {ok, found?}}, note, photo_ids[0..4]}` → `{verification_no: VRF-000001, asset_no, result, photos}`. `inventory.update`. Never changes the asset; append-only, a recheck is a new row. Photos are uploaded first with `entity=asset_verification, entity_no=<asset_no>` (filed in `INVENTORY/ASSET VERIFICATION/<asset_no>`) and linked here. **422** `checks_incomplete` (all four fields), `found_required`, `result_disagrees` (the result follows from the checks), `photo_required` (the whole machine), `location_required`, `condition_required`, `note_required` (not found); **409** `asset_gone` |
| POST | `/verifications/{verification_no}/apply` | `applyVerification`: the only road from a check to the asset. A mismatch writes the found name, brand, model and the place it was found; not found marks the asset `lost` dated the day it was looked for. On the asset's own trail as *Corrected from VRF-…*. `not_applied: [qty]` — an asset is one unit. `inventory.update`. **409** `already_applied`, `superseded` (a newer check exists), `asset_gone`; `noop` when the asset already says it all |
| POST | `/assets/found` | `registerFoundAsset` (`0292`, `0293`, D448, D451): `{name, family_code, description, location, condition, photo_ids[1..4], brand?, model?, note?, status?}` → `{asset_no, code, verification_no, photos}`. The name is saved uppercase; the family numbers the code. `inventory.create`. **422** `family_required`, `name_required`, `description_required`, `location_required`, `photo_required` |
| GET | `/code-families?kind=unit\|counted` | `listCodeFamilies` (`0293`, D451): the families of the one code system, reserved ones left out |
| POST | `/code-families` | `saveCodeFamily`: `{type_name, label_en, label_id?, asset_category?}` → `{code, type_name}`; a unit family takes its letter's next number. `inventory.update`. **409** `family_exists` |
| POST | `/assets/{asset_no}/recode` | `recodeAsset`: `{family_code, reason}` → `{asset_no, code, old_code}`; the next number in the new family, the old code kept in `code_history`. `inventory.update`. **422** `family_unknown`, `reason_required`; same family → `noop` |
| POST | `/records/{kind}/{no}/description` | `describeRecord` (`0294`, D452): `kind` = `asset` \| `item`, `{description}` → `{no, description}`; blank clears it; before and after in the audit trail. `inventory.update`. **404** an item without a code (a service) |
| — | `createAsset` / `registerItem` | (`0294`) `createAsset` also takes `family_code?` (numbers the code, name saved uppercase; left out → the category's default family) and `description?`; **422** `family_unknown`. `registerItem` also takes `description?` and answers `display_code`. `listAssets` and `listStock` rows carry `code`, `family_code`, `family_label`, `description` (assets also `legacy_code`), and search them. Label rows and the public card carry `display_code` and `description` |

A confirmed receipt becomes a `receipt` move at the item's home location —
**in the signature's own transaction**, by the `0169` trigger on
`ops_procure.receipts`, not a client call (D310; before it the live system
never stocked anything). Priced from the line where it carries a price and
`null` where it does not (D172); converted into the item's base unit through
`uom_conversions`. A line naming no catalogue item, an uncounted category, a
`WRONG ITEM`/`RETURN TO SENDER` delivery or a unit with no conversion stocks
nothing and says why in `inventory.receipt.not_stocked`. A stock issue whose
`ref_no` reads like a JO must name one that exists (`0171`).

## `inventory` — timber

| Method | Path | Notes |
|---|---|---|
| GET | `/timber/purchases` | every load, newest first, with volumes, yield and both prices per m³ |
| GET | `/timber/purchases/{purchase_no}` | one load: each log measured, each board reported |
| GET | `/timber/by-vendor` | **per vendor and species**: log m³, board m³ and m², yield, rupiah per log m³, the transport / sawing / other costs summed, and the **landed** rupiah per board m³ and per board m² (width × length, all thicknesses) — the last two decide (D153, `0156`) |
| GET | `/timber/by-month` | totals only, one row per month — loads, vendors, species touched, wood cost, extra cost, landed cost, log/board m³, board m². **No rupiah-per-m³ column**: that figure only means anything within one species (D153), and a month usually mixes several. For reporting; `by-vendor` above is where a rate belongs (`0157`) |
| POST | `/timber/nota/read` | **a read that writes nothing.** Returns `is_timber`, the signals for and against **in words**, the species and total it found, the rows it made sense of, and the rows it could not. Nothing is filed from this — the routing decision is a proposal a person accepts (D200) |
| POST | `/timber/purchases` | a load arriving, **usually from its nota** (D201) — `nota_attachment_id` is optional, and a load whose paper is lost or was never photographed still files here with rows entered by hand (D308). Board and log rows are filed here as timber and **never as transaction lines** — the nota, where there is one, contributes exactly one figure to accounting, its total. **422 with no invoice value**: without it there is no price per m³, which is the only reason the record exists. The seller's claimed m³ is stored beside our own measurement, never instead of it |
| POST | `/timber/nota/read-image` | the same read, **from a photo or PDF**, by a language model behind the Worker's key (`/api/inventory/nota/read`). Answers the same `NotaScan`, `source: image`; every board is checked against plausible sizes and a row that is not wood goes to `unread`. Writes nothing. 501 when no model is configured |
| POST | `/timber/purchases/{no}/costs` | a charge against the load — `angkut`, `potong`, `bongkar`, `lain` — **from its own nota**, usually from somebody else (a trucker, a sawmill). Beside the invoice, never into it: `total_cost` stays what the timber seller billed and the landed figures are summed on read (`0156`). The cost's nota is linked under its own number (`log_cost`, `0155`) and never counts as the load's |
| POST | `/timber/purchases/{no}/logs` | one log: tag, Ø in cm, length in cm. 409 on a duplicate tag |
| POST | `/timber/purchases/{no}/boards` | boards off the saw: t × w × l in mm, and how many. Naming the log is optional — a day's sawing is usually one pile — and reporting boards off a log also marks that log sawn |
| POST | `/timber/purchases/{no}/logs/{tag}/sawn` | for the log that split and yielded nothing. It still counts against the yield, which is the point |
| GET | `/timber/boards` | **the rack**: one row per species and size, with what is on it, what was sawn, what was issued, m³, rupiah per m³ of board and a value. Computed from the sawing reports and the movements — no quantity is stored (A3, D203) |
| GET | `/timber/boards/moves` | one timeline, sawing included. The `sawn` rows are derived from the sawing reports rather than stored twice, so the rack cannot disagree with the rendemen |
| POST | `/timber/boards/moves` | `issue` · `return` · `scrap` · `adjust`. **409 `not_enough_boards`** on an issue or scrap larger than the rack — one of the few places this system blocks rather than warns, because a stack reading −4 is a count nobody can use again (D205); the message names the way through, an opname with a reason. **422** on an issue with no work order, on an adjust or scrap with no reason, and on `sawn`, which is reported through the sawing endpoint so the two can never differ. `purchase_no` is optional and **left null rather than guessed** — it decides what the issue cost (D204) |

Volumes are computed on read: `bulat` is π/4 × d² × L, `persegi` is d² × L, and
the purchase records which convention produced its number (Q39). Yield and
rupiah per board m³ use **only the logs actually sawn** and their share of the
invoice — dividing a whole invoice by the boards off half a load prices the
wood half again too high.

## `events` — the seam for a third service

| Method | Path | Notes |
|---|---|---|
| GET | `/outbox` | `?service=&type=&since=&undelivered=1` |
| POST | `/subscriptions` | `{url, event_types[], secret}` — a webhook |
| POST | `/outbox/{id}/replay` | redeliver |
| GET | `/openapi.json` | every service publishes one |

This is how Google Chat comes back, how a Sheets export is fed, and how any
future system attaches — by subscribing to events and calling the same
endpoints a person's browser calls. **No second write path** (§1.3: "we are
not building a second system").

Event names are `<service>.<entity>.<past tense>`:
`procurement.pr.submitted`, `procurement.approval.requested`, `procurement.line.approved`,
`procurement.round.closed`, `accounting.transaction.posted`,
`accounting.transaction.voided`, `accounting.allocation.recorded`,
`hr.payroll.approved`, `hr.overtime.approved`,
`production.work_order.closed`.

---

## Testing, so a contract is a promise

Each service ships with:

1. **contract tests** — every endpoint, happy path plus every refusal code
2. **RLS tests** — the same call as `finance`, as `employee`, as anon.
   The rekap warns that testing permissions with a service role "answers the
   wrong question" (§6.4); these tests run as a real signed-in user
3. **rule tests** — one per rule in `00-context.md` §A that the service owns.
   A18 is a test, not a paragraph
4. **the integrity job** (ADR-004) in CI against seeded data

A milestone is not DONE until its rule tests are green.


---

## `delivery`

The last leg (D209). Procurement owns what the client ordered and production
owns what came off the floor; this owns what happened to it afterwards.

| Method | Path | Notes |
|---|---|---|
| GET | `/fulfilment` | the board: per project, per order line — **ordered · made · left the yard · arrived · installed**, with the gaps. `made` is **null, not zero**, where no work order exists for that line (F60); `delivered` and `arrived` are different figures and both are shown, because goods on a truck have left the yard and are not on site (F62) |
| GET | `/fulfilment/{project_code}` | one project |
| GET | `/deliveries`, `/installations`, `/snags` | filterable by project; snags by open |
| POST | `/deliveries` | a consignment. **409 `not_enough_made`** when a line asks for more than has been finished and not already shipped, naming made, delivered and available (D210) |
| POST | `/deliveries/{no}/arrive` | **422** without a named receiver and the signed surat jalan — the same two halves receiving requires (D101). **409** on one already arrived or cancelled |
| POST | `/installations` | a visit and what was fitted. **409 `not_enough_on_site`** against `arrived − installed`, never against what merely left the yard |
| POST | `/snags`, `/snags/{no}/close` | raised by whoever saw it, client included; **422** without a description, a raiser, or — on closing — what was actually done |
| GET | `/po/approvals?for_email=&pending=` | purchase orders waiting for leadership's yes, as the chat card reads them (D267). Mirrors the approval-batch shape deliberately: same question, same road, and a second shape for it would be a second thing to keep right |
| POST | `/po/approvals/answer` | the answer, arriving from chat rather than the app. Deliberately **not** `requireAuthority` — the acting session is the chat worker, not the approver; what stands in for it is the token plus **403 `not_the_addressee`**, which is the stronger claim because it names the one person the card went to. **422 `reason_required`** on a decline with no sentence, **409** on one already answered or no longer a draft. The decision is recorded against the account that answered, never the acting session (D69) |
| GET | `/vendor-legs?open_only=` | every trip to a vendor, worst first (W6, D280). `overdue_days` is **null where no return date was promised** — a leg with no promise is absent, not late (D134) — and `short_by` carries the units that never came back |
| POST | `/work-orders/{wo_no}/send-to-vendor` | one trip, one process, one vendor, one quantity. **422 `unknown_process`** outside the vendor vocabulary (which is **not** the four stages: `JOK` is not a stage and `BARANG_MENTAH` precedes the first one), **422 `over_order`** when what is already out plus this trip exceeds the order, **422 `vendor_not_found`** validated at the seam by public id (ADR-004) |
| POST | `/vendor-legs/{leg_no}/receive` | what came back, as a **number**: twenty out and eighteen back is ordinary and the two that stayed are a question for the vendor. **422 `over_sent`** on more back than went — that is somebody else's goods. **422 `returned_before_sent`**, and `noop` on a leg already closed. Posts **no progress**: a vendor returning six sanded pieces does not record that six were sanded, a person does (D266's rule) |
| GET | `/work-orders/{wo_no}/material` | what the run should take against what left the rack, from the order's **own pinned BOM revision** (D256). `expected` is **null**, never zero, for an item the BOM does not name — it comes back as `off_bom` instead. `variance_readable` is false until the run is finished, because half a run has taken half its material |
| POST | `/work-orders/{wo_no}/issue` | the trip that happened, not the trip the list called for. **422 `nothing_to_issue`** when every line is zero — the BOM's list is a proposal and an issue of nothing is a trip nobody made. **422 `not_stocked`** naming every offending line, checked **before any move is written**, because half an issue posted and half refused leaves the rack describing a trip that did not happen. **422 `location_required`**, **404** on an unknown SPK, **409** on a cancelled one. Going below zero is **allowed and flagged** (A6), with the negative lines named in the response — and warned in the form before the confirm as well |
| GET | `/work-names?from=&to=` | the names on production entries that nobody has resolved yet, **grouped by name** — with how many entries and pieces ride on each, where it appears, and a `suggestion` where exactly one active employee matches. `suggestion` is null when **none** matches and also when **several** do; the second case carries `ambiguous` instead, because *we could not tell which* and *we found nobody* are different answers needing different actions (D264). Returns the period's `attribution` beside it: linked, not-a-person, unresolved, and coverage |
| POST | `/work-names/resolve` | one answer for one name, applied to every unresolved entry carrying it in the window. **422 `one_answer_only`** when a name is declared both an employee and not-a-person — refused rather than silently preferring one, because either preference would be the software deciding. **422 `answer_required`** when neither is given: unresolved is a state somebody leaves on purpose, not by submitting. Already-resolved entries are never touched, and `noop` when nothing matched. **409** on an employee who has left, which is a sentence rather than a wall |
| POST | `/work-names/unresolve` | undoing one. Returns the entries to **unresolved**, never to *not a person*: *we were wrong* is not the same answer as *it is a team* |
| GET | `/boxes`, `/boxes/{box_no}` | packed crates, filterable by project, consignment or status. `{box_no}` is what the QR resolves to; **404 is an ordinary answer** here — a label from another job, or a code typed with a digit wrong. Each view carries `position` (*3 dari 5*), derived from the consignment, and `warnings` where the box record and the consignment record disagree |
| POST | `/boxes` | packing one crate. **422 `destination_required`** — where it goes *inside the building* is the one thing a delivery note cannot say and the whole reason this record exists (D262). **422 `contents_required`** on an empty box, because a label with no contents just moves the job of opening the crate to the site. **409 `wrong_project`** when the named consignment belongs to another project |
| POST | `/boxes/load` | attaching packed boxes to a consignment that is going out. **404** on any unknown code, **409** on a box already riding another lorry or on a cancelled consignment |
| POST | `/boxes/{box_no}/scan` | *it is here.* Deliberately has **no refusals**: a box the record says never left is standing in somebody's hands, and refusing the scan would mean it is never recorded at all — the disagreement surfaces as a `warning` on the view instead. Already on site, fitted or flagged returns **`noop`**, so a second tap never undoes the more specific fact already recorded |
| POST | `/boxes/{box_no}/install` | **409 `not_on_site`** when nobody has scanned it — the same rule `/installations` holds one level up, and the only refusal in the whole box flow |
| POST | `/boxes/{box_no}/problem` | **422 `problem_note_required`**. The person holding the box is the only one who will ever know what was wrong, and a red flag with no sentence on it cannot be acted on by anybody in the workshop. Flagging also counts as a sighting: it stamps the scan if there is not one already |
| POST | `/handovers` | the BAST. **422 `bast_required`** without the signed document (D211) — the one refusal here that is about a claim rather than about money. **409** when the project is already handed over, or when nothing has been recorded as delivered or installed at all. Open snags do **not** block it; their count and numbers are **frozen onto the record** (D212) |

`project` module at `write` for every POST above. Building these screens found
that nobody in the seed held it (F61).


---

## `assistant` — John Lau

Turns a sentence into **named calls against the endpoints above**. It owns no
data of its own beyond the conversation, and it is **not a module anybody can
be granted**: it acts with the grants of the person typing (D219).

| Method | Path | Notes |
|---|---|---|
| GET | `/assistant/tools` | the whole catalogue, **including the closed entries**, each with its reason in full. The boundary is a page anybody can read, because a boundary nobody can check is not one (D218) |
| GET | `/assistant/turns` | your own conversation only. Somebody else's questions are a record about them |
| POST | `/assistant/ask` | `{prompt}`. Three gates in order: **is the tool reachable from a prompt at all** (blocked ones refuse here, before permissions, so the refusal reads the same for the CEO as for a new hire); **does this person hold the grant**; **is it a write** (then it is a draft). The reply separates `text` from `facts`, and every fact carries the tool that produced it and the screen showing the same number (D217) |
| POST | `/assistant/drafts/{turn_id}/confirm` | `{fields}` — the payload **as shown and edited**, not as originally parsed. The grant is re-checked here (`may_run` again): a draft is not a licence. Idempotent on the draft's key. A declared tool's seam answer is returned **as the seam gave it** — 403/422/409/404 are read out on the card, not flattened into *failed* (D317) |
| POST | `/assistant/drafts/{turn_id}/abandon` | nothing was written, and the turn says so |

**Closed at every grant level** (D218): `hr.employee_files`, `hr.payroll`,
`hr.attendance`, `it.audit`, `it.settings_write`. The first and the fourth are
the owner's answer; the middle three are a default taken and marked as such in
the catalogue, so reversing one is a single line.

### Declared writes — the confirm card for an interaction with no screen (D317, 0176)

A write tool no longer needs code. It **declares** its seam in
`ops_asst.tool_seams` and its card in `ops_asst.tool_fields`, and one dispatcher
(`src/lib/john-lau-seams.ts`, used by both layers) does the rest:

1. **Draft.** The sentence's arguments (router or model) fill the fields whose
   `arg` names them — and those are the only argument keys a model may send
   (D300); `today` and fixed-text defaults fill the rest; everything else stays
   *— belum diisi —*. The values are resolved once and stored as the draft's
   `args`, keyed by field.
2. **Card.** Every field, editable, labelled in the language in force, required
   ones marked `*`, plus the tool's standing note. Nothing is written.
3. **Confirm.** `may_run` is asked again (a grant can go between the draft and
   the yes, D219). The fields *as the person left them* become the seam's
   parameters — a blank required field or a number that does not read as one
   is refused with the field named, never filled in (D217). Then the seam is
   called **as the person**: `rpc` → PostgREST, in the schema the row names,
   with the draft's idempotency key in `key_param`; `api` → the function of
   that name in the layer's own `src/lib/api` / `src/demo/api` module, with the
   key as its second argument. The seam decides.
4. **Answer.** `ok` settles the draft with `result_ref` of the answer as
   `produced_ref`. Anything else — **refused, invalid, conflict, not found** —
   comes back as the seam's own envelope and is read out on the card with its
   code, the field it names outlined; the draft stays open. **Cancel** is
   `abandon`: nothing was written.

Declared today: `procurement.draft_pr_line` (api `procurement.quickAddLine`,
moved from its hand-written branch as the proof) and `marketing.draft_market`
(rpc `ops_mkt.create_market` — the market form D316 left without a screen).
`procurement.draft_po` and `hr.draft_leave` stay hand-coded: each looks things
up before it drafts (the approved line, the employee by name) and that
lookup is not yet something a row can say.

#### Recipe: a seam in a day, for IT

John Lau never writes schema and never sends SQL. When the owner asks for an
interaction that has no seam yet, IT (with Claude Code, through a normal PR)
adds it:

1. **The seam** — one migration, `supabase/migrations/NNNN_<schema>_<what>.sql`:
   a `security definer` function in the module's own schema (never `ops_core`
   or `ops_asst` — the catalogue refuses those), `set search_path`, that
   **decides inside**: `ops_core.has_permission('<module>.<action>')` first,
   then its own validation, answering only through
   `ops_core.ok/refused/invalid/conflict/not_found` with `detail.field` naming
   the bad parameter's field key. Take a `p_key text default null` and wrap the
   write in `ops_core.idem_replay` / `idem_remember`. Then
   `grant execute on function … to authenticated` (and nothing to `public` —
   `check_execute_grants.sh`).
2. **The catalogue row**, in the same migration: an `ops_asst.tools` row
   (`effect 'write'`, `level 'write'`, the module whose grant it needs,
   `instead_at` = the nearest screen), an `ops_asst.tool_seams` row
   (`kind 'rpc'`, `seam '<schema>.<function>'`, `key_param 'p_key'`,
   `result_ref`, headline and note in both languages) and one
   `ops_asst.tool_fields` row per parameter (key, `param`, type, required,
   both labels, `arg` if a sentence may fill it, default). Optionally an
   `ops_asst.rules` row so the keyword router finds it without a model.
3. **The sandbox copy**: the same tool in `TOOLS` and the same seam row in
   `SEAMS` (`src/demo/assistant/catalogue.ts`), and a stand-in for the
   function in `DEMO_RPC` (`src/demo/assistant/seams.ts`) that answers the
   same refusals. For an `api` seam there is no stand-in — the function must
   already exist in both `src/lib/api/<svc>.ts` and `src/demo/api/<svc>.ts`.
4. **The smoke**: `supabase/local/smoke/NNNN_<what>.sql` — as a writer the
   seam writes once with a replayed key; as a reader it is refused; the row
   counts say so (F163). `ops_asst.seam_problems()` must stay empty.
5. **Verify**: `npm run verify`, `npm run verify:db` (its
   `check-john-lau.mjs` compares the database's declared seams with the
   sandbox's, field by field, and refuses an rpc seam with no stand-in or an
   api seam one layer lacks), then walk the card in the dock (F164). No
   screen and no dispatcher branch changes.

**A read through the prompt is a read.** It writes an `activity_events` row
exactly as opening the screen would (D188). A *refused* ask writes an audit row
recording that the boundary held — **without the prompt text**: asking for a
salary is not misconduct, and a permanent record of the question would be a
worse trail than none.
