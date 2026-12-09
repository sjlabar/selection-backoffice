# Selection.pk back office

Internal app for Selection.pk, a fabric and suits shop. Money is PKR. Dates are shown in Asia/Karachi. This repository is Phase 1 step 1: the app shell, users and roles, and the product / SKU tables. It does not talk to Shopify, couriers, or Google Sheets.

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

Open http://localhost:3000. Products is a read-only list. The other nav items are placeholders.

`pnpm db:seed` inserts a few SKUs in the `SEL-900x` / `S10-9001` range. Every example row is marked `EXAMPLE:`. They are not the stock sheet. Remove them before a real import:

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
db/seed.sql       example products and SKUs
scripts           migrate, seed, purge example rows
src/app           App Router pages
src/components    shell (nav, placeholder page)
src/lib           database access, SKU parsing, nav
tests             unit tests and schema tests
```

`src/lib/db.ts` is the only place that opens Postgres. Pages that read the database are dynamic server pages.

## Schema notes

Step 1 tables: `roles`, `permissions`, `role_permissions`, `users`, `app_settings`, `audit_log`, `products`, `skus`, `sku_aliases`, `sku_cost_history`, `sku_review_queue`. `schema_migrations` is bookkeeping for the migration runner.

Views: `sku_current_cost`, `sku_mixed_colour_numbering`.

Roles are rows, not an enum. The five placeholders are Owner, Manager, Accountant, Warehouse, and Order team. Cost and profit is a permission on Owner only. Approve is a permission on Owner and Manager. There is no password column; sign-in waits until roles are decided.

`app_settings` is the only settings table. The Shopify stock-push keys live there, and the global switch is off.

`sku_review_order_lines` is not created yet because it joins `order_lines`. `sku_cost_history.production_lot_id` has no foreign key until production lots exist.

## ROADMAP

Phase 1, in the order agreed in the Phase 0 summary:

1. Core, users and roles, products and SKUs. This step.
2. Orders: Shopify order sync (read) and manual order entry with the SKU picker.
3. Dispatch and CN: booking, loadsheet, handover, which sets Dispatched.
4. Stock: movements, opening balance, and the Shopify stock push. The push stays off until opening stock is clean.
5. Returns scan and the not-found queue.
6. Import runs for the one-time history load, then cutover (freeze the sheet, final import, reconcile, switch).

Courier payments, expenses, parties, and production are later phases. They are in the nav so the map of the app is visible. Their settings defaults are already seeded.
