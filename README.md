# Selection.pk back office

Internal app for Selection.pk, a fabric and suits shop. Money is PKR. Dates are shown in Asia/Karachi. This repository is Phase 1 step 2: the app shell, users and roles, products and SKUs, and a read-only orders list. It does not talk to Shopify, couriers, or Google Sheets.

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

Open http://localhost:3000. Products and Orders are read-only lists. The other nav items are placeholders.

`pnpm db:seed` inserts a few SKUs in the `SEL-900x` / `S10-9001` range and a few orders numbered `#9001`, `#9002`, and `M-9001` onward. Every example row is marked `EXAMPLE:`. They are not the stock sheet or the order sheet. Remove them before a real import:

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
db/seed.sql       example products, SKUs, and orders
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

Views: `sku_current_cost`, `sku_mixed_colour_numbering`, `sku_review_order_lines`.

Roles are rows, not an enum. The five placeholders are Owner, Manager, Accountant, Warehouse, and Order team. Cost and profit is a permission on Owner only. Approve is a permission on Owner and Manager. There is no password column; sign-in waits until roles are decided.

`app_settings` is the only settings table. The Shopify stock-push keys live there, and the global switch is off.

`sku_review_order_lines` lists live order lines that still have no SKU and whose text matches the review queue. The match uses the same normalisation as SKU aliases. `sku_cost_history.production_lot_id` has no foreign key until production lots exist.

## Orders

Channels are Shopify, WhatsApp, Instagram, Facebook, reseller, and manual. Wholesale stays a party, not an order channel. Statuses are Placed, Confirmed, Dispatched, Delivered, Returned, and Cancelled. Manual Orders sheet values Booked and Pending map to Confirmed. Remitted is a payment status. Cancel pending and returned-by-courier are flags (`cancel_pending`, `courier_returned_at`). `is_old_business` marks the pre-19 Aug archive and is not inferred from the date.

`orders.status` changes only by inserting `order_status_history`. The first history row matches the status the order was inserted with. Later rows follow Placed → Confirmed → Dispatched → Delivered. Cancelled is only before Dispatched. Returned is from Dispatched or Delivered. COD amount is generated: sale minus advance for COD, and zero for bank prepaid.

The orders screen filters by status, channel, and date, and searches the order number and phone. Courier and CN are not columns on `orders`; they belong with shipments, so the list does not search a CN yet. Cost stays hidden until sign-in exists.

## ROADMAP

Phase 1, in the order agreed in the Phase 0 summary:

1. Core, users and roles, products and SKUs.
2. Orders: customers, orders, lines, status history, and a read-only list and detail. This step. Shopify sync and manual order entry are not built yet.
3. Dispatch and CN: booking, loadsheet, handover, which sets Dispatched.
4. Stock: movements, opening balance, and the Shopify stock push. The push stays off until opening stock is clean.
5. Returns scan and the not-found queue.
6. Import runs for the one-time history load, then cutover (freeze the sheet, final import, reconcile, switch).

Courier payments, expenses, parties, and production are later phases. They are in the nav so the map of the app is visible. Their settings defaults are already seeded.
