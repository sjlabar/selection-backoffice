# Selection.pk back office

Internal app for Selection.pk, a fabric and suits shop. Money is PKR. Dates are shown in Asia/Karachi. This repository is Phase 1 step 4: the app shell, users and roles, products and SKUs, orders, dispatch, and stock movements. CN entry is manual. The Shopify stock push is an outbox and stays off. It does not talk to Shopify, courier APIs, or Google Sheets.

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

Open http://localhost:3000. Products and Orders are read-only lists. Dispatch books a CN, builds a loadsheet, and hands it over. The other nav items are placeholders.

`pnpm db:seed` inserts a few SKUs in the `SEL-900x` / `S10-9001` range, a few orders numbered `#9001`, `#9002`, and `M-9001` onward, and example shipments on loadsheets `LS-EX-9001` and `LS-EX-9002`. Every example row is marked `EXAMPLE:` or uses an `LS-EX-` loadsheet number. They are not the stock sheet or the order sheet. Remove them before a real import:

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

Step 2 tables: `customers`, `orders`, `order_lines`, `order_status_history`.

Step 3 tables: `couriers`, `courier_accounts`, `shipments`, `shipment_orders`, `loadsheets`, `shipment_cn_review`.

Step 4 tables: `stock_locations`, `stock_movements`, `stock_opening_review`, `shopify_inventory_sync`.

Views: `sku_current_cost`, `sku_mixed_colour_numbering`, `sku_review_order_lines`, `shipments_booked_not_picked_up`, `shipments_cn_pending`, `stock_on_hand_by_location`, `stock_current`, `stock_negative_or_zero`.

Roles are rows, not an enum. The five placeholders are Owner, Manager, Accountant, Warehouse, and Order team. Cost and profit is a permission on Owner only. Approve is a permission on Owner and Manager. There is no password column; sign-in waits until roles are decided.

`app_settings` is the only settings table. The Shopify stock-push keys live there, and the global switch is off.

`sku_review_order_lines` lists live order lines that still have no SKU and whose text matches the review queue. The match uses the same normalisation as SKU aliases. `sku_cost_history.production_lot_id` has no foreign key until production lots exist.

## Orders

Channels are Shopify, WhatsApp, Instagram, Facebook, reseller, and manual. Wholesale stays a party, not an order channel. Statuses are Placed, Confirmed, Dispatched, Delivered, Returned, and Cancelled. Manual Orders sheet values Booked and Pending map to Confirmed. Remitted is a payment status. Cancel pending and returned-by-courier are flags (`cancel_pending`, `courier_returned_at`). `is_old_business` marks the pre-19 Aug archive and is not inferred from the date.

`orders.status` changes only by inserting `order_status_history`. The first history row matches the status the order was inserted with. Later rows follow Placed → Confirmed → Dispatched → Delivered. Cancelled is only before Dispatched. Returned is from Dispatched or Delivered. COD amount is generated: sale minus advance for COD, and zero for bank prepaid.

The orders screen filters by status, channel, and date, and searches the order number, the phone, and the CN. Courier and CN are not columns on `orders`; the list reads the active shipment. Cost stays hidden until sign-in exists.

## Dispatch

Couriers are M&P, Leopards, TCS, PostEx, Trax, and Sonic. All six are active. There is no Other. Leopards has the COD account `203628` and the Multan account `MX01`. The non-COD Leopards account number is not known, so it is not seeded. M&P account `18A675` is seeded. Charge rules and courier APIs are not in this step.

A CN is typed by hand. Booking leaves the order Confirmed. The order becomes Dispatched only when `hand_over_loadsheet` or `hand_over_hand_delivery` runs, in the same transaction as the `order_status_history` row (`change_source = courier`). Prepaid orders may be handed over with the CN still blank (`cn_pending`). COD orders need a CN before that handover. Hand delivery has no courier and no CN, and the note is required. A CN is unique per courier. The pattern on `couriers.cn_pattern` is a warning on the screen, not a database block.

A courier Returned is `mark_courier_returned`: it sets `orders.courier_returned_at` and `shipments.status = returned`, and does not change the order status. The warehouse scan is a later step. That flag does not put stock back.

Duplicate CNs from the old sheet are not inserted into `shipments`. `flag_cn_for_review` parks them on `shipment_cn_review` so an import can list them instead of failing the load.

Sign-in is not built. Dispatch writes store `users.email = dispatch.placeholder@selection.pk` in the acting-user columns. A negative-stock override on handover is stored as `manager.placeholder@selection.pk` and written to `audit_log`.

Handover posts one `sale_dispatch` movement per order line that has a SKU (`source_key = order_line:<id>:dispatch`). The same key does not post twice. A line with no SKU is skipped. Outgoing stock that would go below zero is blocked unless a manager or the owner overrides it with a reason.

`courier_charge_rules`, `shipment_tracking_events`, and `courier_status_map` are not created yet. Estimates and a tracking inbox belong with courier payments and later tracking. Phase 1 does not call a courier.

## Stock

On-hand stock is the sum of `stock_movements`. Nothing stores a quantity on the SKU. Movements are append-only: a correction is a new reversing row.

Locations are Warehouse (sellable), Damaged, AK Printing, Abdul Waleed Printing, ATT Printing, Embroidery, Cutting, and Dhobi. Only Warehouse is sellable. Damaged and the production locations are never part of the quantity a Shopify push would send.

Movement types are opening balance, purchase, production receipt, sale dispatch, return receipt, wholesale sale, wholesale return, adjustment, and transfer. Each row has a source key so the same event cannot post twice. A transfer is two rows that sum to zero.

An adjustment is pending until a manager or the owner approves it. Pending and rejected rows do not change stock. The approver has to be a different person, unless they are the owner. Approving an outgoing adjustment that would go below zero needs the same override as a dispatch.

`return_receipt` is in the type list and can be posted, but the returns scan that would create those rows is step 5. `mark_courier_returned` does not post one.

`shopify_inventory_sync` is an outbox. A trigger queues a SKU after a sellable movement or an open-demand change, and only when `app_settings.shopify_inventory_sync_enabled` is `true`. The seeded value is `false`, so example data queues nothing. This step does not call Shopify and does not store a token.

The stock screen lists on hand, open demand, and available, with search. A SKU page lists its movements. Adjustments are requested and approved on their own screen. Sign-in is not built: a request is the warehouse placeholder, and the decision is the manager or owner placeholder.

Opening sheet rows that are negative, blank, unmatched, or mixed sit in `stock_opening_review`. The example seed includes two of those. It does not import the real stock sheet.

## ROADMAP

Phase 1, in the order agreed in the Phase 0 summary:

1. Core, users and roles, products and SKUs.
2. Orders: customers, orders, lines, status history, and a read-only list and detail. Shopify sync and manual order entry are not built yet.
3. Dispatch and CN: booking, loadsheet, handover, which sets Dispatched.
4. Stock: movements, opening balance, adjustments, and the Shopify stock outbox. The push stays off until opening stock is clean. This step.
5. Returns scan and the not-found queue. `return_receipt` movements are posted there, into Warehouse or Damaged.
6. Import runs for the one-time history load, then cutover (freeze the sheet, final import, reconcile, switch).

Courier payments, expenses, parties, and production are later phases. They are in the nav so the map of the app is visible. Their settings defaults are already seeded.
