# Selection.pk back office

Internal app for Selection.pk, a fabric and suits shop. Money is PKR. Dates are shown in Asia/Karachi. This repository is Phase 1 plus courier payments and courier API booking: the app shell, users and roles, products and SKUs, orders, dispatch, stock movements, the warehouse returns scan, history importers, opening stock, the cutover reconcile screen, and COD settlement statements. CN entry on the dispatch screen stays manual until an account's booking API is turned on. The Shopify stock push stays off until opening-stock review rows are resolved. The importer reads a local CSV, XLSX, or Leopards HTML `.xls` file. `--sheet` picks a workbook tab. Title and note rows above the header are skipped, and sheet row numbers stay the same. An `.xlsx` whole number is read without a trailing `.0`. A date or datetime cell, including a date-formatted Excel serial, is read as an ISO date or datetime. Text cells stay text, so a long CN or phone number is not turned into scientific notation. It does not talk to Shopify, courier portals, or Google Sheets. Booking calls a courier only when that account's switch is on, and the tests mock that HTTP. Order webhooks, **Sync now** on `/shopify`, the cron poll, `pnpm shopify:sync`, and `pnpm shopify:sync-products` only send GraphQL queries. `pnpm shopify:push-stock` is a dry run until `--apply`, which sets Shopify available for linked SKUs. The stock push stays off.

Hosting later is a normal Node server (`next start`) plus Postgres 17. The database uses only core Postgres, so it can move between hosts with a dump and restore.

## Run locally

Requirements: Node.js 22, pnpm 10, Postgres 17.

```bash
cp .env.example .env.local
# edit DATABASE_URL if your local user or database name differs

pnpm install
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Open http://localhost:3000. Sign in with a staff username or phone. There is no public sign-up. The first Owner is created with `pnpm user:create-owner` (it prompts, or reads `OWNER_DISPLAY_NAME`, `OWNER_USERNAME`, `OWNER_PASSWORD`, and optional `OWNER_PHONE`). Do not commit that password. Products lists SKUs. Owner and Manager can add a SKU or edit descriptive fields from Products or Stock. Orders can be entered by hand, confirmed, cancelled, corrected before booking, and exchanged. Dispatch books a CN, builds a loadsheet, and hands it over. While courier tracking APIs are off, Dispatch also marks a parcel delivered or returned by the courier. Returns scans a CN, records sellable and damaged pieces, and sets the order to Returned. Stock shows on hand and the opening-stock review. Opening count is a draft you submit, then a manager or the owner approves. Import lists runs and the review rows on a run. Payments lists courier statements, the difference lists, and COD still pending from the courier. Owner, Manager, and Accountant can upload a courier statement from Payments. Expenses are entered, approved, and totalled by month. Profit and loss is a monthly report for the Owner. Parties show balances, a ledger, wholesale bills, and payments received. Production follows lots from fabric through packing, and stock enters the warehouse only when a packing batch is complete.

A SKU import reads a local export. Dry run is the default:

```bash
pnpm import:skus -- --file examples/sku-master.example.csv
pnpm import:skus -- --file examples/sku-master.example.csv --apply
pnpm import:orders -- --file examples/orders.example.csv
pnpm import:manual-orders -- --file examples/manual-orders.example.csv
pnpm import:shipments -- --file examples/orders.example.csv
pnpm import:shipments -- --file examples/manual-orders.example.csv --kind manual
pnpm import:returns -- --file examples/returns-scan.example.csv
pnpm import:opening-stock -- --file examples/opening-stock.example.csv
pnpm import:opening-stock -- --file examples/opening-stock.example.csv --apply
pnpm import:courier-statement -- --file examples/courier-mp.example.csv --courier mnp --account 18A675 --statement-ref EX-MP-FILE-9001
pnpm import:parties -- --file examples/parties.example.csv
pnpm import:parties -- --file examples/parties.example.csv --apply
pnpm import:expenses -- --file examples/expenses.example.csv
pnpm import:expenses -- --file examples/expenses.example.csv --apply
pnpm shopify:sync -- --since=2026-11-01
pnpm shopify:sync-products
pnpm shopify:push-stock
pnpm shopify:push-stock -- --apply
pnpm couriers:sync-tracking
```

`--apply` writes the rows. A dry run of Orders, Manual Orders, shipments, and returns applies inside a transaction, writes the report, and rolls the writes back, so a commit-time status check shows up before a live apply. Every file importer accepts `--sheet <tab>` for a workbook. On the hosted app, staff use **Sync orders now** and **Sync products now** on `/shopify`. `pnpm shopify:sync` reads orders, and `pnpm shopify:sync-products` reads products and variants, from the Shopify Admin API. Both need `SHOPIFY_STORE_DOMAIN` and either `SHOPIFY_CLIENT_ID` plus `SHOPIFY_CLIENT_SECRET`, or `SHOPIFY_ADMIN_TOKEN`. `pnpm shopify:push-stock` logs the available quantity and does not call Shopify. `--apply` also needs `SHOPIFY_LOCATION_ID` and the global stock-push switch on. `pnpm couriers:sync-tracking` reads tracking for accounts that have been turned on. Hostinger cron can call `/api/couriers/cron/tracking` with `COURIER_CRON_SECRET`. It does not book or cancel. None of these commands run in CI, and the tests mock HTTP. The SKU import does not post stock movements. The orders import writes customers, orders, and lines, and does not create shipments or stock movements. Shipments and returns run after those orders are applied. They set historical statuses directly and post no stock. Opening stock `--apply` saves a submitted count and still posts no stock. A manager or the owner approves the count on the Opening count screen, and that approval is what posts opening balances. The example files are synthetic (`EXAMPLE:` rows). Remove them with `pnpm db:purge-example` before a real import.

`pnpm db:seed` inserts a few SKUs in the `SEL-900x` / `S10-9001` range, a few orders numbered `#9001`, `#9002`, and `M-9001` onward, example shipments on loadsheets `LS-EX-9001` and `LS-EX-9002`, one example not-found scan in batch `R-EX-9001`, example courier statements `EX-MP-9001`, `EX-LEO-9001`, and `EX-PX-9001`, example expenses (two matching transport bills, a draft, an approved rent, a printing cost with no lot, a Meta daily spend of 100 with its tax, a recurring rent draft, and a printing cost on example lot `L-EX-001`), and a synthetic October 2026 profit and loss month (`#9010`, `M-EX-9011` onward, statements `EX-PNL-`, bills `W-EX-9010` onward). Example lots are `L-EX-001` (late at printing) and `L-EX-002` (packed, typed cost waiting). `#9002` is marked returned by the courier and is not received in the warehouse. `#9007` is delivered COD that the courier has not paid. Every example row is marked `EXAMPLE:` or uses an `LS-EX-` / `R-EX-` / `EX-` number. They are not the stock sheet, the order sheet, a courier portal export, or the Expenses tab. Remove them before a real import:

```bash
pnpm db:purge-example
```

Checks:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm start
```

`pnpm test` runs the unit tests always. The schema tests run when `DATABASE_URL` is set and migrations have been applied. With no database URL, those tests are skipped.

## Migrations

SQL files live in `db/migrations` and run in filename order. `pnpm db:migrate` applies any file that is not yet listed in `schema_migrations`. It reads `DATABASE_URL` from the environment, or from `.env` / `.env.local` if the variable is unset. A second run skips files that already applied.

There is no down migration. To start over locally, drop the database and migrate again.

Apply migrations before `pnpm start` on a new database. The Next.js build does not connect to Postgres.

## Project layout

```
db/migrations     plain SQL, applied in order
db/seed.sql       example products, SKUs, orders, and shipments
scripts           migrate, seed, purge example rows
src/app           App Router pages
src/components    shell (nav, placeholder page)
src/lib           database access, SKU parsing, nav
tests             unit tests and schema tests
```

`src/lib/db.ts` is the only place that opens Postgres. Pages that read the database are dynamic server pages.

## Schema notes

Step 1 tables: `roles`, `permissions`, `role_permissions`, `users`, `app_settings`, `audit_log`, `products`, `skus`, `sku_aliases`, `sku_cost_history`, `sku_review_queue`. `schema_migrations` is bookkeeping for the migration runner.

Step 2 tables: `customers`, `orders`, `order_lines`, `order_status_history`. Manual entry adds `order_submit_keys`. Shopify sync adds `shopify_webhook_events`, `shopify_sync_runs`, `shopify_product_sync_runs`, `shopify_variant_reviews`, and `shopify_cancel_reviews`.

Step 3 tables: `couriers`, `courier_accounts`, `shipments`, `shipment_orders`, `loadsheets`, `shipment_cn_review`.

Step 4 tables: `stock_locations`, `stock_movements`, `stock_opening_review`, `shopify_inventory_sync`.

Step 5 tables: `return_batches`, `return_scans`, `return_receipts`, `return_receipt_lines`, `return_not_found_queue`.

Step 6 tables: `import_runs`, `import_row_links`, `import_review_items`. History shipments keep `shipments.courier_status_raw`. A returns line with no condition on the sheet is `condition_pending` and posts no stock.

Views: `sku_current_cost`, `sku_mixed_colour_numbering`, `sku_review_order_lines`, `shipments_booked_not_picked_up`, `shipments_cn_pending`, `stock_on_hand_by_location`, `stock_current`, `stock_negative_or_zero`, `returns_courier_returned_not_received`, `returns_not_found_open`.

Roles are rows, not an enum. A person can hold more than one. Permissions are the union, and the map lives in `src/lib/permissions.ts`. Cost and profit is Owner only. Approvals are Owner and Manager, and a person cannot approve their own row unless they are the Owner. Sign-in is a username or phone plus an argon2id password. Sessions live in the database and in an httpOnly cookie. Five wrong passwords in 15 minutes lock the next try for 15 minutes. The Owner resets a password from Users; the person must change it at the next sign-in. `pnpm db:seed` also inserts synthetic staff (`example.owner`, `example.manager`, `example.accountant`, `example.warehouse`, `example.orders`, and `example.desk` who is Accountant and Warehouse) with the password `example-pass-9001`. That password is not a real credential. `pnpm db:purge-example` removes those users.

`app_settings` is the only settings table. The Shopify stock-push keys live there, and the global switch is off.

Migration `032` adds `skus.selling_price`, the `edit_products` permission for Owner and Manager, and `settlement_upload_previews` for an in-app statement dry run. Parallel work keeps migrations 028–031.

Migration `033` adds the imported delivery and return date functions and repairs import-only history already stored. Staff-changed orders are not rewritten.

Migration `034` adds `import_status_history_at`, so a re-import status row is never stamped earlier than the previous history row. Date repair uses the same floor.

Migration `035` maps Leopards `Return To Sender` to returned, allows a tracking sync trigger of `cron`, and is safe to apply when that map row was already inserted by hand. `Ready for Return` and `Return to Origin` stay unmapped.

Migration `036` stamps tracking-driven Dispatched and Delivered history with the courier event time, so P&L uses that Asia/Karachi month. A missing courier time falls back to the sync clock. Existing courier history written at sync time is rewritten from stored tracking events. Status history stays chronological.

Migration `037` makes P&L and delivered-not-paid use the same best delivery date as import-only orders when tracking marks the parcel delivered. A nightly re-import can still stamp Dispatched on the import clock. History stays chronological, and a 26 Dec courier delivery counts in December even if that imported Dispatched row is dated 1 Jan.

`sku_review_order_lines` lists live order lines that still have no SKU and whose text matches the review queue. The match uses the same normalisation as SKU aliases. `sku_cost_history.production_lot_id` points at `production_lots` when the owner approves a typed packing cost.

## Orders

Channels are Shopify, WhatsApp, Instagram, Facebook, reseller, and manual. Wholesale stays a party, not an order channel. Statuses are Placed, Confirmed, Dispatched, Delivered, Returned, and Cancelled. Manual Orders sheet values Booked and Pending map to Confirmed. Remitted is a payment status. Cancel pending and returned-by-courier are flags (`cancel_pending`, `courier_returned_at`). `is_old_business` marks the pre-19 Aug archive and is not inferred from the date.

`orders.status` changes only by inserting `order_status_history`. The first history row matches the status the order was inserted with. Later rows follow Placed → Confirmed → Dispatched → Delivered. Cancelled is only before Dispatched. Returned is from Dispatched or Delivered. COD amount is generated: sale minus advance for COD, and zero for bank prepaid.

The orders screen filters by status, channel, and date, and searches the order number, the phone, and the CN. Courier and CN are not columns on `orders`; the list reads the active shipment. Line cost, profit, and margin are included only for the Owner.

`/orders/new` enters a WhatsApp, Instagram, Facebook, reseller, or manual order. The customer is found by Pakistani mobile and reused when that phone is already stored. The SKU is picked from the active list, including old `S##-` codes. Free-text SKU is rejected. Quantity, price, payment mode, advance, discount, note, and message id are saved. There is no separate delivery-charge column: a delivery charge can sit in the line price or the note. Sale is the line totals minus the order discount. COD stays the generated sale minus advance. The order number is the next `M-` serial and skips any `M-` number already stored, including imported ones. The same form key cannot create two orders. Save as Placed, or Save and Confirm. Confirming does not deduct stock. If available stock is short, the screen warns and still allows the save. The hard block stays at dispatch. A duplicate message id on the same channel is rejected.

On the order page, Owner, Manager, and Order team can Confirm a Placed order (booking requires Confirmed), set or clear Cancel pending, and Cancel a Placed or Confirmed order that is not booked, with a reason. Cancelling here does not call Shopify. Cancel the Shopify order on Shopify too. A later Shopify sync does not move a local Confirm back to Placed and does not reopen a local Cancel. Shopify customer, lines, and amounts stay read-only. A manual order can be corrected while it is Placed or Confirmed and not yet booked. An exchange replacement is corrected on the Exchange screen, not with the manual-order correction. Every status change is an `order_status_history` row with the signed-in user.

An exchange is its own replacement order, linked to the original by order number (`#11126` or an `M-` number). Staff with `edit_orders` (Owner, Manager, Order team) open **Exchange** from the order list, load the original order, and enter:

- the item coming back, chosen from the original order
- the replacement going out
- the prices used for those items, which staff can change when an order has no item price
- optional courier charges collected from the customer
- the reason: Customer choice, or Our mistake / defective

The price difference is replacement value minus the returned item value. Customer choice: equal price collects nothing extra; a dearer replacement collects the difference; a cheaper replacement records the amount owed back to the customer. No payout is made in this step. Courier charges collected are added to the amount to collect. COD is that amount, or the parcel is prepaid. Our mistake collects nothing.

Extra items ordered with an exchange are a separate normal order for the same customer. The Exchange screen can start that order. If both travel together, confirm both orders and book one parcel for the selected orders on Dispatch.

The original parcel still comes back through the returns scan. An exchange receipt names the replacement order. When that replacement is already linked, the scan fills the replacement number. Sellable pieces go back to Warehouse. Damaged pieces go to Damaged.

A sheet row with Payment Mode `Replacement` is imported as an exchange with an unknown reason, sale 0, COD 0, and flagged. The reason is not guessed. If the notes name exactly one original order (`Exchange #11126`, `old order #10004`, or an `M-` number), that number is stored and linked when the order exists. Two numbers, or a bare number, are left unlinked. Staff classify the reason later.

## Shopify order sync

Online order detail stays on Shopify. This app keeps a working copy keyed by `shopify_order_id`. The copy is the customer, the lines, and the amounts. Fulfilment, CN, stock, and any status other than Placed or Cancelled stay here.

Env vars, with no real values in the repo:

- `SHOPIFY_STORE_DOMAIN` — the `*.myshopify.com` host. A custom domain is rejected.
- `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` — Dev Dashboard app credentials. The app uses the client credentials grant, caches the 24-hour token in memory, and renews it before expiry. The token is not stored in the database and is not logged.
- `SHOPIFY_ADMIN_TOKEN` — fallback Admin API token when a custom-app token is still in use. Ignored when both client id and secret are set.
- `SHOPIFY_WEBHOOK_SECRET` — HMAC secret for `orders/create`, `orders/updated`, and `orders/cancelled`.
- `SHOPIFY_CRON_SECRET` — shared secret for `GET` or `POST /api/shopify/cron/orders`. Hostinger cron can call that URL. The secret may be sent as `X-Shopify-Cron-Secret`, `Authorization: Bearer …`, or `?secret=`.
- `SHOPIFY_LOCATION_ID` — numeric id of the Shopify location that is the warehouse. Stock push apply sets available there. Leave it blank until that location is chosen.

The read path needs only `read_orders`, `read_products`, `read_customers`, and `read_inventory`. Stock push apply would add `write_inventory`; leave that push off. `read_all_orders` is not requested, so an order poll older than Shopify's default 60-day window can come back empty. Customer name, phone, and address also need protected customer data access. For a custom app, request that in Dev Dashboard > app Settings > Access requests. Shopify grants it right away. **Check connection** on `/shopify` reports the granted scopes and whether those customer fields came back. It does not write orders and does not print the personal values.

History is imported from the sheet first. Set the cutover start on `/shopify` after that import. Automatic order polling does nothing until the cutover is set. A Shopify order created before that instant is never inserted. Updates after cutover still apply to a pre-cutover order that is already stored, so a later cancel, cancel-pending tag, or edit is not missed. Incremental polling resumes from the last successful run, minus 30 minutes of overlap. A second poll is refused while one is running.

A delivered, dispatched, returned, or cancelled order that came from the sheet keeps its sale, discount, payment, lines, and cost snapshots when Shopify later sends the same order number. The poll may attach `shopify_order_id` and record the raw Shopify status. P&L keeps using the imported amounts. A still-open imported order keeps a Confirmed status unless Shopify cancelled it, keeps a known cost snapshot, and does not gain a second copy of a sheet line. If that order already has a booked shipment, the poll does not rewrite its lines, amounts, or payment mode. One bad order is counted and skipped; `/shopify` lists the order number and the reason. The rest of the page still applies.

Hostinger cron, every 15 minutes, with no shell on the app:

```bash
curl -fsS -H "X-Shopify-Cron-Secret: $SHOPIFY_CRON_SECRET" "https://YOUR-HOST/api/shopify/cron/orders"
```

If the cron form only accepts a URL:

```bash
curl -fsS "https://YOUR-HOST/api/shopify/cron/orders?secret=$SHOPIFY_CRON_SECRET"
```

The webhook is `POST /api/shopify/webhooks/orders`. It checks `X-Shopify-Hmac-Sha256` before it stores anything. The raw body is stored once per `X-Shopify-Webhook-Id`. A repeat of that id does not apply again. A topic this app does not handle is acknowledged and ignored.

```bash
pnpm shopify:sync -- --since=2026-11-01
```

`--since` is midnight in Asia/Karachi when it is a date. The poll pages `orders` by `updated_at` through the Admin GraphQL API (`2026-10`), 10 orders and 20 lines at a time, so one query stays under Shopify's 1,000-point cap. A throttle is retried. The order client refuses a mutation or a subscription before any request is sent. The stock push uses a separate client that allows only `inventorySetQuantities` and a read of available at the warehouse location. Neither client opens Google Sheets or a courier portal.

Mapping:

- Customers upsert on `shopify_customer_id`, then on the Pakistani mobile. A phone that already belongs to a different Shopify customer is not taken. A name already stored is left as it is. The order still keeps the shipping snapshot.
- `order_no` is the Shopify name, such as `#8972`. `shopify_order_id` is the unique key. Sale and discount come from the current totals. COD stays COD. A paid non-COD gateway is bank prepaid. `payment_status = remitted` is not overwritten.
- Cancel Pending (the tag, including `Cancel Pending (tag)`) sets `cancel_pending` and does not change status. A real `cancelled_at` moves Placed or Confirmed to Cancelled through `order_status_history` with `change_source = shopify`. Dispatched, Delivered, and Returned stay where they are, and a row is opened in `shopify_cancel_reviews`. A later cancel for the same order does not open a second row, and resolving the row does not reopen it. The raw Shopify status still shows Cancelled. Fulfillment does not set Confirmed, Dispatched, Delivered, or Returned.
- Lines match `skus.shopify_variant_id`, then the canonical SKU code, then `sku_aliases`. A miss keeps the line, with `sku_id` null and a `sku_review_queue` row (`source = shopify`). The order sync does not create a SKU and does not write `shopify_variant_id`. `unit_cost_snapshot` is filled once from cost history and is not replaced on a later sync.
- Shipments, stock movements, and the stock-push outbox are not written.

```bash
pnpm shopify:sync-products
```

The product poll reads the catalogue (active, draft, and archived) through the same Admin API. It sends no mutations. A variant is stored on a SKU only when its SKU text matches `skus.sku_code` or `sku_aliases.alias_norm`: `products.shopify_product_id`, `skus.shopify_variant_id`, and `skus.shopify_inventory_item_id`. A miss, or a match that would replace a different variant id, goes to `shopify_variant_reviews`. No product and no SKU is created. One SKU keeps one variant id. If the product already has a different Shopify product id, the variant can still be linked and the product id is left as it is. The query reads `inventoryItem.id`, so the token needs `read_inventory` as well as `read_products`. A token that cannot read that field fails the poll. This command does not push stock.

`/shopify` lists order polls, product polls, webhook events, unmatched variants, unmatched lines, and cancel-after-dispatch reviews. Owner and Manager can open it (`view_shopify_sync`). Sync now, the connection check, the cutover start, linking a variant or a line, and resolving a cancel review need `edit_shopify_sync` (Owner and Manager). The link stores the Shopify ids, writes a `sku_aliases` row with source `shopify` when the text is a new spelling, and fills `sku_id` on waiting order lines with that text. The audit log records who did it. Blank text and `SKU missing` are not saved as an alias: that line alone is linked, so every missing line is not given the same SKU. The picker lists active SKUs. A discontinued SKU is rejected.

The example seed stores one webhook (`example-webhook-9001`), one order poll and one product poll whose summaries start with `EXAMPLE:`, one unmatched variant (`EXAMPLE: chiffon not in the SKU list`), one cancel review on `#9009`, and stock-push rows for `SEL-9001A` (a sent quantity, a failed row, and one pending row) using fake inventory item `90010002`. Remove them with `pnpm db:purge-example`. Tests use fake payloads and a mocked `fetch`. They do not call Shopify.

## Dispatch

Couriers offered for a new booking are M&P, Leopards, TCS, PostEx, and Trax. There is no Other. Sonic and Trax are one courier: Trax's merchant platform is sonic.pk, and the Trax account is `002272`. The owner confirmed that on 23 Dec 2026. The `sonic` row stays so older shipments, loadsheets, returns, and imports keep their Sonic label and their foreign keys. A parcel recorded as Sonic uses the Trax adapter and account `002272`. Sheet text `Sonic` imports as Trax. A CN is unique across Sonic and Trax together. Leopards has the COD account `203628`, the Multan account `MX01`, and the non-COD account `7001`. Trax account `002272` is seeded. M&P account `18A675` is seeded. `7001` and `002272` are the account numbers the owner gave on 10 Dec 2026. They are setup rows, so `pnpm db:purge-example` leaves them in place. Charge rules are not in this step. Tracking is read-only and off until an account is turned on.

A CN is typed by hand while booking API is off. Booking leaves the order Confirmed. The order becomes Dispatched only when `hand_over_loadsheet` or `hand_over_hand_delivery` runs, in the same transaction as the `order_status_history` row (`change_source = courier`). Prepaid orders may be handed over with the CN still blank (`cn_pending`). COD orders need a CN before that handover. Hand delivery has no courier and no CN, and the note is required. A CN is unique per courier. The pattern on `couriers.cn_pattern` is a warning on the screen, not a database block.

A courier Returned is `mark_courier_returned`: it sets `orders.courier_returned_at` and `shipments.status = returned`, and does not change the order status. That flag does not put stock back. Stock comes back only when the warehouse saves a return receipt.

`/dispatch/delivery` is the manual delivery list while tracking APIs are off. Warehouse, Order team, Manager, and Owner can tick several dispatched courier parcels and mark them Delivered with a delivery date. P&L counts the sale on that Asia/Karachi date, from the `order_status_history` row. The shipment becomes Delivered in the same step. A second mark is left unchanged. The same screen can flag selected parcels as returned by the courier, using `mark_courier_returned`. The order stays Dispatched until the warehouse scan. A later tracking sync only moves a shipment forward, so a parcel already Delivered or Returned is not moved backward, and payment status is not set from tracking.

Duplicate CNs from the old sheet are not inserted into `shipments`. `flag_cn_for_review` parks them on `shipment_cn_review` so an import can list them instead of failing the load.

Dispatch writes store the signed-in user. A negative-stock override is allowed only when that person can approve, and the audit log records them. Import commands still use the system user `dispatch.placeholder@selection.pk`, which cannot sign in.

Handover posts one `sale_dispatch` movement per order line that has a SKU (`source_key = order_line:<id>:dispatch`). The same key does not post twice. A line with no SKU is skipped. Outgoing stock that would go below zero is blocked unless a manager or the owner overrides it with a reason.

`courier_charge_rules` is not created yet. Estimates still belong with courier payments. Tracking events and the status map are in. See Courier tracking below.

## Courier tracking

`/dispatch/tracking` is Owner and Manager (`view_courier_tracking`). Turning an account on, or mapping an unknown wording, needs `edit_courier_tracking`. Warehouse and the order team do not open it. Tracking is off on every account until someone turns it on. The credential prefix stored on the account is an environment variable name. The secret is not stored in the database.

```bash
pnpm couriers:sync-tracking
```

On the hosted app, Hostinger cron calls `GET` or `POST /api/couriers/cron/tracking`. The same function is `syncCourierTracking`. One run picks active shipments that are not delivered, returned, cancelled, or lost, batches CNs per account, and calls that courier's tracking adapter. Each courier batch is written in a few set-based queries and committed before the next batch, so a slow remote database still keeps the parcels already synced. Already stored events are skipped in one lookup. The 90-second budget is checked after every batch, then the lock is released. If the courier says Delivered or Returned and the parcel or a Confirmed order does not move, the CN is listed on `/dispatch/tracking` and the next run tries again. Events are stored with `source = 'api'`. The same shipment, time, wording, and location is not stored twice. A verified row in `courier_status_map` sets the shipment status forward only. Spec 4.5 then updates the order: pickup, in transit, and out for delivery become Dispatched and post `sale_dispatch` once; Delivered becomes Delivered; Returned sets `courier_returned_at` and leaves the order Dispatched, so it shows on the returned-by-courier list. Payment status is never set from tracking. The shipment date uses the courier event time, read as Asia/Karachi. History stays chronological, so a courier Delivered stamp is never earlier than a later import clock already on that order. P&L and delivered-not-paid still use the courier delivery date, the same best-date rule as import-only orders. If the courier gives no time, the sync clock is used. A Confirmed order with a Booked parcel does not need a loadsheet handover first: a pickup or delivery scan dispatches it, then applies the later status. Leopards `Tracking Detail` wins over `booked_packet_status` when both are present, so a Delivered scan is kept even if the summary still says `Assign to Courier`. A wording that is not in the verified map is stored and listed for review. It is not guessed. Mapping it on the page writes a courier-specific verified row and applies the same rule. A late scan after Delivered is stored and does not move the shipment backward. Stock that would go below zero is reported on that CN and does not apply the status. The next run tries again.

Accounts with `api_enabled = false` are skipped. A turned-on account with a missing variable is skipped and the run names the variable, not a value. Retries use backoff on HTTP 429 and 5xx. Calls to one account are spaced out. Each run is a row in `courier_tracking_sync_runs`, with one row per account.

Env vars, with no real values in the repo. `PREFIX` is `courier_accounts.api_credential_ref`.

- `PREFIX_API_KEY`, `PREFIX_API_PASSWORD` — Leopards.
- `PREFIX_TOKEN` — PostEx.
- `PREFIX_API_KEY` — Trax.
- `PREFIX_CLIENT_ID`, `PREFIX_CLIENT_SECRET` — TCS. The sync exchanges these for a bearer token and does not store the token.
- `PREFIX_USERNAME`, `PREFIX_PASSWORD` — M&P. Set the account prefix to `MNP` and set `MNP_USERNAME` and `MNP_PASSWORD`. Tracking then POSTs bulk tracking with `AccountNo` from the courier account. If both variables are unset, tracking falls back to the public CN lookup. Booking still needs the username and password, and booking stays off.
- `COURIER_CRON_SECRET` — shared secret for `GET` or `POST /api/couriers/cron/tracking`. Hostinger cron can call that URL. The secret may be sent as `X-Courier-Cron-Secret`, `Authorization: Bearer …`, or `?secret=`. If the variable is missing, the endpoint refuses and does not run. A second call while a run is in progress returns 409. The handler stops at 90 seconds so Hostinger's 120-second Node.js request limit does not leave the lock held. A leftover `running` row is closed on the next call once the lock is free.

Hostinger cron, every 15 or 30 minutes, with no shell on the app:

```bash
curl -fsS -H "X-Courier-Cron-Secret: $COURIER_CRON_SECRET" "https://YOUR-HOST/api/couriers/cron/tracking"
```

If the cron form only accepts a URL:

```bash
curl -fsS "https://YOUR-HOST/api/couriers/cron/tracking?secret=$COURIER_CRON_SECRET"
```

`?account=` limits the run to one account id or account number. `?cn=` or `?cns=` limits it to those CNs, comma-separated. Use those only for a test call.

Optional URL overrides. Leave them unset to use the default. Several defaults are marked TODO-verify in the adapter file and should be checked before that account is turned on.

- `LEOPARDS_TRACK_URL` — default `https://merchantapi.leopardscourier.com/api/trackBookedPacket/format/json/`. TODO-verify: older docs use `new.leopardscod.com`. TODO-verify: `packet_list` and `Tracking Detail`, and the batch cap (this sends 10).
- `POSTEX_TRACK_URL` — default `https://api.postex.pk/services/integration/api/order/v1/track-bulk-order`. Header `token`. GET with query `TrackingNumbers`. Each `dist` row is `{ trackingNumber, trackingResponse }`; history is `trackingResponse.transactionStatusHistory`. Times are ISO with `+0500`. If a bulk row has no history, the sync calls `POSTEX_TRACK_ORDER_URL` (`.../v1/track-order/<CN>`). Cap 10. A CN with no history is a per-CN note and does not fail the run.
- `TRAX_TRACK_URL` — default `https://sonic.pk/api/shipment/track`. TODO-verify: path, `tracking_number` plus `type=0`, the `Authorization` header (the key, not Bearer), and `details.tracking_history`. sonic.pk is Trax's merchant platform. Sonic and Trax are the same courier, so a Sonic-labelled parcel is tracked with this adapter and account `002272`. One CN per call.
- `TCS_AUTH_URL` — default `https://ociconnect.tcscourier.com/auth/api/auth`.
- `TCS_TRACK_URL` — default `https://ociconnect.tcscourier.com/tracking/api/Tracking/GetDynamicTrackDetail`. The COD API guide says GET with a JSON body `{ "consignee": ["CN"] }`. TODO-verify: GET versus POST, and whether more than one CN is accepted. This sends one.
- `MNP_TRACK_URL` — default `https://mnpcourier.com/mycodapi/api/Tracking/Bulk_Consignment_Tracking_New`. POST `{ Username, Password, AccountNo, Consignments }` with up to 200 CNs. Primary path when `MNP_USERNAME` and `MNP_PASSWORD` are set. `AccountNo` is the courier account number (`18A675`). Event time is `TransactionTime` (`MM/dd/yyyy HH:mm:ss`, Asia/Karachi). `BookingDate` (`dd Mon yyyy`) and payment fields are not used.
- `MNP_PUBLIC_TRACK_URL` — default `https://tracking.mulphilog.com.pk/api/CNTracking`. GET with `consignment` and `id=4`. Fallback only when the prefix username and password are unset. One CN per call, three at a time.

The example seed stores one tracking event and one unknown wording, `Hub scan pending review`, on `M-9001`, plus a sync run whose note starts with `EXAMPLE:`. No courier was called. Remove them with `pnpm db:purge-example`. Tests use fake payloads and a mocked `fetch`. They do not call a courier.

## Courier booking

Booking is separate from tracking. `courier_accounts.booking_api_enabled` defaults to false. Turning tracking on does not turn booking on. An Owner or Manager turns booking on from `/dispatch/tracking` (`edit_courier_tracking`). The same credential prefix is used. The secret stays in the environment.

When the switch is off, dispatch keeps the CN box. When it is on, **Book via API** asks for a confirmation that shows each order's COD (sale minus advance) and the amount that will be sent. One parcel sends the sum. One CN each sends that order's COD. The amount is read from the order again at confirm time. If it changed, nothing is booked. A failed call shows the courier's error and leaves the order unbooked. A saved booking uses `booking_source = api`, stores the CN, and leaves the order Confirmed. Spec D2 still applies: the order becomes Dispatched only at pickup or loadsheet handover.

The same CN cannot be stored twice for one courier (spec 4.2). An order cannot have two active shipments (spec 4.3). If the courier returns a CN we cannot save, the error includes that CN and the order stays unbooked.

**Cancel API booking** is shown when that courier's adapter can cancel, and only for a parcel that is still booked. The local row is cancelled only after the courier accepts it. The order stays Confirmed. TCS cancel is not called until `TCS_CANCEL_URL` is set.

**Generate courier loadsheet** is shown for Leopards, PostEx, and M&P (M&P also needs `MNP_LOCATION_ID`). Trax and TCS keep the manual loadsheet unless `TRAX_LOADSHEET_URL` or `TCS_LOADSHEET_URL` is set. The manual "Add to loadsheet" button stays either way. Generating a loadsheet does not hand it over and does not dispatch the orders.

The label page is `/dispatch/shipments/<id>/label`. If the courier returned an HTTPS URL with no secret in it, the page links to it. Otherwise, or when the response is a PDF, the page prints a slip from our CN, consignee, address, pieces, weight, and COD. PDF bytes are not stored.

Every book, cancel, and loadsheet HTTP call is a row in `courier_api_calls`: request summary without secrets, response, user, and time. The list is on `/dispatch/tracking`.

A parcel recorded as Sonic books, cancels, and builds a loadsheet through the Trax adapter and account `002272`. Tracking and booking stay off until that account is turned on.

Optional booking settings. Leave them unset to use the default, except the Trax ids and the TCS shipper fields, which have no default. Check the TODO-verify notes before turning an account on.

- `LEOPARDS_BOOK_URL` — default `https://merchantapi.leopardscourier.com/api/bookPacket/format/json/`. TODO-verify: host, `destination_city` as a city id from `getAllCities`, and `slip_link`.
- `LEOPARDS_CITIES_URL` — default `https://merchantapi.leopardscourier.com/api/getAllCities/format/json/`. TODO-verify: `city_list` id and name.
- `LEOPARDS_ORIGIN_CITY` — default `self`. TODO-verify.
- `LEOPARDS_SHIPMENT_TYPE` — omitted unless set. TODO-verify the value (`overnight` or another code).
- `LEOPARDS_CANCEL_URL` — default `https://merchantapi.leopardscourier.com/api/cancelBookedPackets/format/json/`.
- `LEOPARDS_LOADSHEET_URL` — default `https://merchantapi.leopardscourier.com/api/generateLoadSheet/format/json/`. TODO-verify: `load_sheet_id` and `slip_link`.
- `POSTEX_BOOK_URL` — default `https://api.postex.pk/services/integration/api/order/v3/create-order`. Header `token`. TODO-verify against the v4.1.9 guide. `invoiceDivision` defaults to 1 (`POSTEX_INVOICE_DIVISION`). `POSTEX_PICKUP_ADDRESS_CODE` is sent only when set.
- `POSTEX_CANCEL_URL` — default `https://api.postex.pk/services/integration/api/order/v1/cancel-order`. TODO-verify: PUT versus POST (`POSTEX_CANCEL_METHOD`, default PUT).
- `POSTEX_LABEL_URL` — default `https://api.postex.pk/services/integration/api/order/v1/get-invoice`. TODO-verify: a JSON URL versus a PDF. A PDF is not stored.
- `POSTEX_LOADSHEET_URL` — default `https://api.postex.pk/services/integration/api/order/v2/generate-load-sheet`. TODO-verify the path and `loadSheetId`.
- `TRAX_BOOK_URL` — default `https://sonic.pk/api/shipment/book`. TODO-verify: status `0` means success, and the city list at `TRAX_CITIES_URL` (default `https://sonic.pk/api/cities`). These have no default and must be set or the call is not sent: `TRAX_PICKUP_ADDRESS_ID`, `TRAX_PRODUCT_TYPE_ID`, `TRAX_SERVICE_TYPE_ID`, `TRAX_SHIPPING_MODE_ID`, `TRAX_CHARGES_MODE_ID`, `TRAX_PAYMENT_MODE_COD`, `TRAX_PAYMENT_MODE_PREPAID`. `TRAX_INFORMATION_DISPLAY` defaults to `0`. TODO-verify each id.
- `TRAX_CANCEL_URL` — default `https://sonic.pk/api/shipment/cancel`. TODO-verify.
- `TRAX_LABEL_URL` — unset. A label is requested only when this is set. TODO-verify.
- `TRAX_LOADSHEET_URL` — unset. Manual loadsheet until this is set. TODO-verify the path. The body sent is `{ "tracking_numbers": [...] }`.
- `TCS_BOOK_URL` — default `https://ociconnect.tcscourier.com/ecom/api/booking/create`. TODO-verify the COD guide body, `servicecode` default `O` (`TCS_SERVICE_CODE`), and `parametertype` default `COD` / `PREPAID`. These have no default and must be set: `TCS_ACCOUNT`, `TCS_COST_CENTER_CODE`, `TCS_SHIPPER_NAME`, `TCS_SHIPPER_ADDRESS`, `TCS_SHIPPER_CITY`, `TCS_SHIPPER_MOBILE`. The database account number is not sent as the TCS account.
- `TCS_CANCEL_URL` — unset. Cancel is not called until this is set. TODO-verify.
- `TCS_LOADSHEET_URL` — unset. Manual loadsheet until this is set. TODO-verify.
- `TCS_LABEL_URL` — unset. A label is requested only when this is set. TODO-verify.
- `MNP_BOOK_URL` — default `https://mnpcourier.com/mycodapi/api/Booking/InsertBookingData`. Booking stays off. The body follows the COD API manual: `AccountNo`, `locationID`, `ReturnLocation`, `subAccountId`. The CN comes back in `orderReferenceId`. Weight is kilograms unless `MNP_WEIGHT_UNIT=g`. `MNP_SERVICE` defaults to `Overnight`. `MNP_LOCATION_ID` and `MNP_SUB_ACCOUNT_ID` must be set or the call is not sent. `MNP_RETURN_LOCATION` defaults to `MNP_LOCATION_ID`.
- `MNP_CANCEL_URL` — default `https://mnpcourier.com/mycodapi/api/Booking/VoidConsignment`. Sends `locationID` and `consignmentNumberList`. Booking stays off.
- `MNP_LOADSHEET_URL` — default `https://mnpcourier.com/mycodapi/api/Booking/GenerateLoadSheet`. The loadsheet call is not in the COD API manual. `MNP_LOCATION_ID` must be set or the call is not sent. Booking stays off.

The example seed stores one booking log whose text starts with `EXAMPLE:` and did not call a courier. `pnpm db:purge-example` removes it. Tests use fake payloads and a mocked `fetch`. They do not call a courier.

## Stock

On-hand stock is the sum of `stock_movements`. Nothing stores a quantity on the SKU. Movements are append-only: a correction is a new reversing row.

Locations are Warehouse (sellable), Damaged, AK Printing, Abdul Waleed Printing, ATT Printing, Embroidery, Cutting, and Dhobi. Only Warehouse is sellable. Damaged and the production locations are never part of the quantity a Shopify push would send.

Movement types are opening balance, purchase, production receipt, sale dispatch, return receipt, wholesale sale, wholesale return, adjustment, and transfer. Each row has a source key so the same event cannot post twice. A transfer is two rows that sum to zero.

An adjustment is pending until a manager or the owner approves it. Pending and rejected rows do not change stock. The approver has to be a different person, unless they are the owner. Approving an outgoing adjustment that would go below zero needs the same override as a dispatch.

`return_receipt` is posted by the warehouse scan. Sellable pieces use source key `return_line:<id>:sellable` into Warehouse. Damaged pieces use `return_line:<id>:damaged` into Damaged. `mark_courier_returned` does not post one.

`shopify_inventory_sync` is the queue and the log. A trigger queues a SKU after a sellable movement or an open-demand change, and only when `app_settings.shopify_inventory_sync_enabled` is `true`. The seeded value is `false`. Open rows in `stock_opening_review` block turning that switch on. Turning it on, or linking a SKU, queues a first push. The quantity sent is `GREATEST(qty_available, 0)` at send time: warehouse on hand minus placed and confirmed demand. A damaged or production location does not change it. Dispatch lowers on hand and leaves open demand by the same amount, so the pushed number stays the same. The push is an absolute set of Shopify available (`inventorySetQuantities`, `changeFromQuantity: null`), so a Shopify order that already reduced Shopify available is overwritten with the software's number.

```bash
pnpm shopify:push-stock
pnpm shopify:push-stock -- --apply
pnpm shopify:push-stock -- --apply --reconcile
```

Dry run logs each linked SKU and does not call Shopify. `--apply` sends only when the switch is on, and only for SKUs with `shopify_inventory_item_id`. Example SKUs (`EXAMPLE:` notes) are skipped. Several changes to one SKU inside the debounce (default 60 seconds) stay one queue row. A failed send waits with backoff and is marked failed after 5 tries. A Shopify rate limit puts the row back without using up a try. Reconcile reads Shopify available at `SHOPIFY_LOCATION_ID` and queues a set when it differs. Every sent row stores the quantity. `/shopify/stock` shows the queue, the last pushes, the failures, and the on/off switch for the Owner and the Manager. The token is not stored in the database.

The stock screen lists on hand, open demand, and available, with search. A SKU page lists its movements. Adjustments are requested and approved on their own screen. The request and the decision store the signed-in user. SKU cost is on that page only for the Owner. The stock-push switch, queue, and log are on `/shopify/stock`.

## Returns

One receipt is one parcel. Its lines are the order lines, with a piece count for sellable, damaged, and missing. Sellable plus damaged plus missing has to equal the pieces being accounted for. A courier return has to account for every piece on the line. A second live receipt for the same shipment is rejected by a unique index, and scanning that CN again does not add stock.

The live scan sets the order to Returned only by an `order_status_history` row with `change_source = returns_scan`. A history import uses `change_source = import` and posts no stock. A direct update of `orders.status` still fails. A full customer return of a Delivered order also becomes Returned. A partial customer return, an exchange, or a courier parcel received while the order is already Delivered is saved with `status_conflict` and does not change that Delivered status. An exchange receipt still needs the replacement order number. That is the link from the returned original item to the exchange parcel. An order line with no SKU is saved and posts no stock.

A CN that matches no shipment is one open row in `return_not_found_queue`. Scanning it again does not add a second open row. A short CN such as `646` is logged as invalid and is not queued. If that short text is already a booked CN, the scan still finds the shipment. When the same CN is on two couriers, the screen asks which courier. Linking a not-found row to a shipment later creates the receipt and marks the row linked. Scan error and Ignore close it with a note and add no stock. `shipment_exists_now` on the open list means the CN was booked after the scan.

The returns screen is the scan, the receive form, the not-found queue, and the list of parcels the courier says are returned but the warehouse has not received. Writes store the signed-in user.

Voiding a receipt is not built. Returned has no transition back, and a history edge cannot be inserted twice. Closing a batch, an unexpected SKU found in the parcel, and the return-charge link are not built. `settlement_line_id` has no foreign key until courier payments exist. Adding a CN does not pop a prompt inside booking; the open queue shows that the shipment exists now.

Opening stock is a physical count at cutover, per SKU and location. History imports do not post it. A count session is draft, then submitted, then approved. The warehouse screen saves draft lines (SKU search, location, counted quantity). `pnpm import:opening-stock` reads a local count CSV or XLSX. Dry run is the default. `--apply` saves a submitted session and writes review rows. Neither path posts `stock_movements` before approval.

Approval, by a manager or the owner, posts one `opening_balance` per SKU and location. The source key is `opening:count:<session id>`, so approving again does not post a second time. If that SKU and location already has movements, approval does not post another opening. It shows the difference (counted minus on hand) and parks a pending adjustment for the existing adjustment screen. A difference of zero posts nothing.

Unknown SKU text, a negative, blank, zero, or non-number quantity, a duplicate SKU and location, an unknown location, and an active SKU with no line at a location in the count go to `stock_opening_review`. Nothing is dropped. No SKU is created from the count. The example seed includes two review rows and one draft count that is not approved. It does not import the real stock sheet.

## Import

`import_runs` is one local file and one area. `dry_run` is the default. It writes the run report and nothing in the business tables. `apply` is an explicit flag.

Each sheet row is imported, imported with a flag, applied from a later sheet change, or sent to review. A second run of the same source name uses `import_row_links`: the same source key and the same cell hash is unchanged. Unchanged rows are decided from the stored hash and are not loaded one by one.

A later run of Orders or Manual Orders applies a change when it is safe. Status moves forward through `order_status_history` with `change_source = import`, including the in-between steps the status graph requires. Delivered to Returned is applied. Cancelled after Dispatched is not a legal step, so that row stays on the review list. Courier and CN are still written by the shipments import: a CN that appears later creates the parcel, and a CN correction updates an import parcel that is not settled and has no API tracking or booking. COD, sale, lines, and payment mode change only while the order is still before dispatch and settlement. Anything a person already changed in the app — confirm, cancel, edit, a manual delivered mark, an exchange, or a booking — is left alone and stays on the review list. The stored hash is updated only when the change is fully applied, so the same change is not processed twice. The run summary counts applied, skipped-for-review, and unchanged rows. `--report-missing` opens a review row for a source key that is absent from this file. Nothing is deleted.

After Shopify order sync is live, bots still write those Shopify orders to the master sheet. A sheet row that matches a `channel = shopify` order with no import link is linked in `import_row_links` and then brought forward with the same re-import rules. Shopify stays the source of truth for the customer, lines, prices, and cancellations: a later sheet run does not undo a Shopify cancellation, and it does not replace Shopify lines with sheet lines. If the sheet says Dispatched and Shopify later cancels, the existing cancel-after-dispatch review stays open and the order keeps its dispatched status. The shipments import finds the linked order, or falls back to `orders.order_no` for `channel = shopify`, and creates the parcel from the sheet CN. Orders created before the Shopify cutover keep the history-import path they already have.

Stock follows the opening-stock cutover. History before an approved opening count posts no `sale_dispatch` and no return movement: those pieces are already in the physical count, and posting them again would corrupt on-hand stock. After opening stock is approved, a sheet move to Dispatched posts `sale_dispatch` once per line, using the same source key as handover. A sheet return still posts no stock. Pieces come back only when the warehouse saves a return receipt.

Returns and parties re-runs still leave a changed stored row as it is. They now report that change on the run (`changed`, and an open `changed_since_last_import` review) instead of treating it as silence.

## Daily re-import

Bots still write the master sheet. Export Orders, Manual Orders, Returns Scan, Parties, and Expenses to dated local files, then run the importers from the box that holds those files. Dry run first if you want the report without writes.

```bash
pnpm import:orders -- --file /path/orders.csv --apply --report-missing
pnpm import:manual-orders -- --file /path/manual-orders.csv --apply --report-missing
pnpm import:shipments -- --file /path/orders.csv --apply --report-missing
pnpm import:shipments -- --file /path/manual-orders.csv --kind manual --apply --report-missing
pnpm import:returns -- --file /path/returns-scan.csv --apply
pnpm import:parties -- --file /path/parties.csv --apply
pnpm import:expenses -- --file /path/expenses.csv --apply
```

`--sheet Orders` (or the matching tab) reads a workbook. `--snapshot YYYY-MM-DD` sets the run date. A row that becomes Delivered or Returned on that daily run is stamped with the run time, and the parcel `delivered_at` or `returned_at` follows that history. That history stamp is never earlier than the previous status row, so a date-only snapshot cannot land before an afternoon first import. P&L still uses the best delivery or return date for an import-only order. A Shopify-synced order that the sheet later marks Delivered is counted once, on that delivered history row. Courier tracking and Shopify sync are not treated as a person's edit. A sheet status that is behind a tracked status is left as stored, the hash is updated, and no review row is opened. A missing product cost can be filled from the sheet when the stored line cost is empty; a different non-zero cost, and a sale, SKU, or CN correction after dispatch or settlement, opens one review row that lists the changed fields. That row reopens if the sheet row changes again after it was closed. A SKU Quantity change is informational, because this import does not post stock.

After a backup, close review rows that the new rules would auto-resolve, without changing business data:

```bash
pnpm import:close-stale-reviews
pnpm import:close-stale-reviews -- --apply
```

The first command is a dry run. The command prints applied, skipped-for-review, unchanged, and error counts. A row that fails to apply is rolled back on its own savepoint and listed as an error. It does not open Google Sheets.

Migration `033` rewrites import-only delivered and returned history already on live to the best date available: a courier tracking time, else the matched statement date, else `shipments.delivered_at` / `returned_at`, else the order date. An order with any staff, courier, Shopify, or returns-scan history is left alone. P&L, the delivered-not-paid ageing list, and the home delivered-not-paid count read that same date.

On the synthetic seed, after migrate and seed, P&L months are: August 2026 has `M-9003` delivered (old business, left out of retail sales). October 2026 has the P&L sample (`#9010`, `#9016`, `#9017`, `M-EX-9011`, `M-EX-9012`, `M-EX-9013`, and old-business `M-EX-9015`): ordinary retail sales Rs 23,300, and `M-EX-9013` returned in the same month. December 2026 has `#9007` delivered, Rs 3,200, still unpaid. January 2027 has `#9006` Rs 4,500 and `#9008` Rs 4,900, because those import-only parcels have a matched courier statement dated 1 Jan 2027, and the statement date wins over the earlier shipment timestamp.

The SKU importer reads a stock-sheet export (`SKU`, `Quantity`, `Cost Price`). A valid code becomes a product and a SKU. `S##-` codes are stored with `is_legacy_code`. Cost Price becomes `sku_cost_history` with source `import_stock_sheet`. A blank or invalid cost still imports the SKU and opens a review row. A product that has both a single-colour SKU and numbered colours is imported and flagged. Blank text, "SKU missing", and text that is not a SKU code go to `sku_review_queue` (`stock_sheet`). They do not create a SKU. Quantity is reported and not posted. Opening stock is a later import.

Owner and Manager can also add a SKU in the app (`/products/new`). A new code uses the SEL- prefix and the same parse rules as `src/lib/sku.ts`. Typing `SEL-9010A` creates that product. Typing `SEL-9010A-2` adds colour 2, and creates the product if it is missing. Existing S##- codes stay valid and cannot be created here. The form stores the product name, notes, barcode, and selling price. Cost is Owner only and writes `sku_cost_history`. Saving a SKU posts no stock. The audit log records who created or edited it. An existing code cannot be renamed. Descriptive fields, selling price, Owner cost as a new history row, and discontinue are the edits.

The orders importer reads an `Orders` export, then a `Manual Orders` export. Customers are matched with `normalize_pk_phone`. That rewrite accepts `03XXXXXXXXX`, `3XXXXXXXXX`, `923XXXXXXXXX`, `00923XXXXXXXXX`, and `92` followed by a leading `0` (`+9203…`). A foreign or unreadable phone is kept as raw text on the order, no customer is matched, and the row is imported with a flag. Order Stage (or Manual Orders Status) goes through `map_sheet_order_status`, and Payment Received through `map_sheet_payment_status`. `Cancelled (Merged)` is stored as Cancelled, and the notes keep that it was merged. `Cancel Pending` with no other stage keeps the order open as Confirmed, sets `cancel_pending`, and flags the row. Status is written only by inserting `order_status_history` with `change_source = import`. Comma-separated SKUs become one line each. A SKU is resolved through `skus` and `sku_aliases`. Text that does not match keeps `sku_text_raw`, leaves `sku_id` null, and opens `sku_review_queue`. No SKU is created. Booked and Pending on Manual Orders are stored as Confirmed and flagged.

Manual Orders Source `WhatsApp Retail` maps to WhatsApp, and `WhatsApp Reseller` maps to reseller. Matching ignores case and spacing. Payment Mode `Bank Deposit` and `Non-COD` are bank prepaid. `Replacement` is imported as an exchange with an unknown reason: bank prepaid, sale 0, COD 0, flagged for review. The reason is not guessed. A blank Sale Amount is imported as 0.00 with `sale_amount_unknown`; P&L leaves a delivered row like that out of sales and lists it as a data gap. A blank or 0 Qty is imported as qty 0 with a flag, including Cancelled history. Product Cost may use a thousands comma (`2,250`). Negative or unreadable amounts and qty values that are not whole numbers still go to review. The dry-run report lists the reason on every review or flagged row.

Shopify rows re-run by `shopify_order_id`, then by channel plus external ref, then by order number. Manual rows with a blank Order # get an `M-` number and re-run on `import_row_links` key `sheet_manual:r<row>`. The same cell hash is unchanged. A different hash is applied when the rules above say it is safe; otherwise it stays "changed since last import". `is_old_business` is set only when the sheet has an old-business column that says so. It is not inferred from the date. Courier and CN are kept on the report and in the content hash. This import does not create shipments. A first history stamp for Delivered, Returned, or Cancelled uses the order date, not the import clock.

The shipments importer reads the same Orders and Manual Orders exports, after those orders are applied. It links each row through `import_row_links` on the order source key (`sheet_orders:<order no>` or `sheet_manual:r<row>`). Courier text maps onto the couriers already in the database. `Postex` and `PostEx` are PostEx. `Sonic` is Trax. `Other`, an unknown name, and a CN with no courier go to review through `flag_cn_for_review`. No courier row is created. One CN per courier: a duplicate goes to `shipment_cn_review` and is not inserted again. Sonic and Trax share that CN rule. A dispatched order with a blank CN goes to review as missing, unless it is prepaid, in which case the parcel is stored with `cn_pending`. Hand delivery is a shipment with no courier and no CN. `cn_raw` and the sheet tracking wording (`courier_status_raw`) are kept. The shipment is inserted already in its historical status, with `booking_source = import`. `import_history_shipment` does not call the handover functions, so no `sale_dispatch` movement is posted. A second run with the same source key and the same cells is unchanged. A later CN creates or corrects the parcel as described above. After the shipments run, import-only delivery and return dates are refreshed from tracking, the statement, the parcel, or the order date.

The returns importer reads a Returns Scan export, after shipments exist. A CN that matches one shipment creates a batch, a scan, and a receipt. The sheet has no condition, so the receipt lines are `condition_pending` and post no stock. A scan of a Delivered order is saved with `status_conflict` and does not change that status. A scan of a Dispatched order sets Returned through `order_status_history` with `change_source = import`. A CN that matches nothing opens `return_not_found_queue`. A short CN such as `646` is logged as invalid and queued as an incomplete scan. Scanning the same CN again does not open a second queue row or a second receipt. Courier-returned parcels that are not in the scan file are not given receipts. They stay on the not-received list. Re-run uses `sheet_returns:r<row>`.

Opening stock is the physical-count import above. It runs after SKUs exist.

Courier statements are a CSV, XLSX, or Leopards HTML `.xls` file for M&P, Leopards, TCS, PostEx, or Trax. In the app, Payments → Upload a statement asks for courier, account, statement reference, and the file. Rarely used importer fields sit under Optional. The next screen is a dry-run preview with totals, matched and unmatched counts, and errors. Confirm applies exactly the previewed file and inputs stored in the database, so the upload does not depend on a persistent local disk. The same file hash is rejected, and a second confirm does not import twice. The signed-in user is stored. The upload limit is 8 MB. The CLI path is unchanged: dry run is the default. `--apply` writes the statement and its CN lines. The same file hash is rejected (`Yeh file pehle import ho chuki hai`). `--replace` is only while that statement is still imported: old lines are voided and kept. A second COD payment for the same CN is not imported; it stays on the duplicate review list. A CN with no shipment stays on the unmatched list. A COD difference above PKR 1 is kept and does not become Remitted. `--ibft-fee 100` records the M&P fee as an adjustment outside the printed net. `--received` marks the statement received after apply. The command does not open a courier portal. A Trax file uses `--courier trax --account 002272`. `--courier sonic` is the same account. A Trax statement matches a CN stored on either Trax or Sonic. `--sheet` picks a workbook tab. TCS workbooks that use namespace prefixes such as `<x:sheet>` are read. A Leopards cheque `.xls` that is HTML with COD, billed charges, and adjustments is read as those three sections. The CN column may be `CN#`. A `Grand Total` row at the end of each table is skipped.

M&P Income Tax, Sales Tax, and WTH Tax can have 3 decimals. The schema stores PKR to 2 decimals, so each tax is rounded half-up to paisa. The line net is computed from the original 3-decimal figures and then rounded, so the statement net stays aligned with the file. A Leopards negative adjustment is a credit and is stored on `other_adjustment`.

## Expenses

An expense is draft or submitted, then approved, then voided. Only an approved row is in the monthly category and P&L views. The owner or a manager approves it, and that person is not the one who entered it, unless they are the owner. Void keeps the row and needs a reason. A refund is a new reversal row with a positive amount; once approved it counts as minus.

Categories are the 16 expense-app names. The display name can change. The code and the P&L group stay. Old sheet names such as Staff Salary map through aliases. SadaPay tax is not entered by hand: a Meta Ads row creates it at the rate in `app_settings.sadapay_tax_rate` (0.09), and the tax row follows that Meta row's status. A typed daily Meta number needs approval. The Marketing API is not called.

A production category with a lot id is lot cost and is left out of operating expenses. The same category with no lot is production extra and is listed for review. Charges on a COD courier statement are not expenses. A non-COD account (Leopards `7001`) can post one expense for that statement, with source key `settlement:<id>:noncod`. Personal spending from a business account is Misc. There is no personal money account.

Money accounts are Cash, Bank, SadaPay, JazzCash, and Easypaisa. A new courier bank receipt has to name one of them. Receipt attachments store a file name, a reference, and a hash of that metadata. The file bytes are not stored.

Recurring templates create one draft per month. Generating the same month again does not add a second draft. Drafts do not count until they are submitted and approved.

## Profit and loss

`/reports/pnl` is the Owner only (`view_cost_and_profit`). Anyone else gets 403. There is no P&L table. The month is computed from orders, wholesale bills, courier statements, approved expenses, and SKU cost.

Retail sales count when the order becomes Delivered, in the Asia/Karachi month of that change. For import-only history that month is the best available delivery date, not the import snapshot. Wholesale sales count on the bill date. A return reduces the month the order became Returned, or the return bill's date. Import-only returns use the same best-date rule. Cancelled orders are listed and are not sales. Orders flagged old business are left out. A delivered order with `sale_amount_unknown` is left out of sales and listed as a data gap. An exchange uses a net treatment, because an exchange receipt leaves the original order Delivered and this report reverses a sale only when the order itself becomes Returned. The original sale stays. A customer-choice exchange adds the signed price difference to net sales, so a dearer replacement increases sales and a cheaper replacement reduces them. Courier charges collected on that exchange are income. The replacement cost is cost of goods. When the returned piece comes back sellable, that piece's cost is reversed, so net cost is replacement cost minus the returned piece cost, including when the two costs differ. Our mistake collects nothing. The replacement cost is a warranty expense at product cost, not retail price. A sellable wrong item that returns to stock has its cost reversed, so the loss is the replacement only. A damaged piece keeps its cost, because it did not return to sellable stock. A delivered exchange whose reason is still unknown is listed as a data gap. Courier statement charges stay a separate cost. Only approved expenses count. Courier charges are the deductions on a statement (charges, tax, and a negative adjustment such as the M&P IBFT fee), plus an approved Leopards non-COD expense. That expense replaces the statement it is linked to, so the invoice is not counted twice. A production expense linked to a lot is lot cost, not an operating expense, and it is not added on top of SKU cost. Cost of goods uses the line's cost snapshot, or SKU cost history on the delivery or bill date when the snapshot is empty. Meta Ads and the SadaPay 9% tax are two approved rows. The rate is not applied again.

The screen compares the month with the previous month, links to the underlying lists, and downloads a CSV. Data gaps list units with no SKU cost, delivered COD not yet on a statement, expenses still draft or submitted, unconfirmed wholesale bills, old-business orders, delivered orders whose sale amount is unknown, and delivered exchanges whose reason is still unknown. October 2026 in the example seed is a full month of those cases. Partial returns that leave the order Delivered, capital drawings, and a closed-month lock are not in this report.

`pnpm import:expenses` reads a local CSV or XLSX export of the Expenses tab. Dry run is the default. `--apply` writes submitted rows with source key `sheet_expenses:<row>`. A second run of the same row does not duplicate. The amount column may be `Amount` or `Amount (PKR)`. A date written with a time, such as `2026-12-06 19:00:00`, is stored as that date. Category names go through the existing aliases. A legacy Meta Ads row does not invent a SadaPay tax row: the sheet tax rows are imported as themselves. The PKR 1 test row goes to review for being the test row. A blank Payment Method or Paid From is imported with a flag. `import_sheet_expense_row` is the one-row function that command calls.

Entry stores the signed-in user. Approval, void, restore, and category changes require the approve permission (Owner or Manager) and record that person. Import commands still use the system accountant and owner rows, which cannot sign in.

## Parties

Wholesale buyers and suppliers live in `parties`, not in retail `customers`. A balance is calculated. It is not stored on the bill. Positive means the party owes us. Cash sales do not change it. Opening balances sit on the party. Credit over the limit is a warning and the bill is still saved. Due dates use the party's terms, or 15 days.

A bill is a credit sale, a cash sale, a return, a payment received, or an adjustment. Sale and return lines are real SKUs. A payment can be split across money accounts. An offset row is a note, not money into an account. Saving, editing, or voiding posts only the stock difference through `stock_movements`. A history import (`source_key` starting `sheet_`) posts no stock. A bill flagged as a possible duplicate does not count until a manager confirms it or voids it. Void keeps the row and needs a reason. Every save writes `audit_log`.

`expenses.vendor_id` points at a supplier party. `expenses.production_lot_id` points at a production lot. Approved fabric purchases, lot charges, and supplier payments are in the same derived ledger.

`pnpm import:parties` reads a local CSV or XLSX of the Parties tab, Wholesale_Cash_Sales, or CreditCash Sales. Dry run is the default. It does not open Google Sheets. `--sheet` picks a workbook tab. A cash sale with a blank Party ID keeps the Party Name as the walk-in name. CreditCash Sales may name that customer `Customer`, `Party/Customer`, or `Party / Customer`. Received Now = 0 creates no payment row. OPENING rows set each party's locked opening balance. A CreditCash Sales tab with no Bill No becomes one bill marked possible_duplicate when the original bill is stored; otherwise that bill goes to review saying it was not stored, and the rest of the file still runs. If that tab has no Payment Method, the bill is stored as possible_duplicate with no payment row, and the payment is left for a person to confirm. Confirming it as a separate sale still needs the payment. Dry run checks the same party, SKU, account, and duplicate rules as apply. The example file is synthetic.

A new party or bill stores the signed-in user. An edit, a void, and duplicate review need Owner or Manager. An opening-balance change is Owner only. Bill-line cost is not included for anyone else.

## Production

A lot moves through fabric, printing, embroidery, cutting, dhobi, suiting, and packing. The order is not enforced. Those stages are not SKU stock. Places are the existing non-sellable locations: AK Printing, Abdul Waleed Printing, ATT Printing, embroidery, cutting, and dhobi.

Fabric is bought in meters from a supplier party. An approved purchase is a negative ledger entry. Meters issued to a lot cannot exceed the meters bought. A lot charge is a vendor bill for printing or a later stage. A supplier payment comes out of a money account and is not an expense. Draft, submitted, approved, and voided follow the expense approval rules. Only approved rows change the balance or the lot cost.

Stock enters the warehouse when a packing batch is marked stocked and its packing stage is done. The source key is `lot:<lot id>:b<batch no>:<sku id>`. A history batch posts no movement. Voiding a stocked batch posts a reversing row. Going below zero needs a manager or the owner and a reason.

The cost per piece is typed on the packing line. The Owner or a Manager approves it into `sku_cost_history`, and that person is not the one who typed it unless they are the Owner. Stock-in does not wait for that. Lot cost (fabric issued, approved charges, and approved expenses linked to the lot) is compared with typed cost times pieces. The difference is a check, not a block. Those figures are included only for the Owner. A production-category expense with a lot is lot cost. The same category with no lot stays production extra.

The spec maps today's tracker rows. It does not define a file importer, so there is no production import command. Example lots `L-EX-001` and `L-EX-002` are synthetic. Remove them with `pnpm db:purge-example`.

Fabric, charges, payments, and typed cost store the signed-in user. Warehouse can pack and stock a batch. Stages stay with the Owner and Manager. Approval stores the approver. The approver is a different person, unless they are the Owner.

Each of those imports records a source summary on the run: orders by status, sale and COD, shipments per courier, return scans, receipts and not-found, the physical count per SKU, and, for a courier statement, the statement net and COD. The cutover screen (`/import/reconcile`) compares that summary with the live database. A difference with no review row is highlighted. Open opening-stock review rows are listed as blocking Shopify stock sync. Other open queues are listed and can stay open. The screen is read-only: the Manager and the Owner can view it, and it does not turn the Shopify switch on. Export is a CSV from the same page.

## ROADMAP

Phase 1, in the order agreed in the Phase 0 summary:

1. Core, users and roles, products and SKUs.
2. Orders: customers, orders, lines, status history, the list and detail, Shopify order sync (webhooks and a read-only poll), manual order entry, confirm / cancel / cancel pending, and exchange or replacement entry.
3. Dispatch and CN: booking, loadsheet, handover, which sets Dispatched. Manual delivered and courier-returned marks while tracking APIs are off.
4. Stock: movements, opening balance, adjustments, and the Shopify stock outbox. The push stays off until opening stock is clean.
5. Returns scan and the not-found queue.
6. Import runs for the one-time history load, then cutover. The run framework, the SKU master, orders, shipments, returns, the opening-stock count, and the cutover reconcile screen are in place.

Phase 2 starts with courier payments: statements, CN lines, unmatched and difference lists, COD pending with ageing, and bank receipts. Expenses are in: money accounts, categories, approval, monthly totals, and the link from a bank receipt to an account. Parties are in: balances, the ledger, wholesale bills, payments received, and a local parties import. Production lots are in: fabric purchases, the stage chain, packing batches that stock the warehouse, lot charges, and supplier payments. The monthly profit and loss report is in. Charge rules and the return-charge link on a warehouse receipt are not in this step.
