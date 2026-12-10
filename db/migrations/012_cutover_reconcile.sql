-- Cutover reconcile (10 A.5 steps 3 and 4). Plain Postgres. No extensions.
--
-- The screen compares source totals stored on import_runs.dry_run_report
-- with live queries. It does not write, and it does not turn Shopify stock
-- sync on. view_cutover is the Manager and the Owner. The other placeholder
-- roles do not get it.

INSERT INTO permissions (code, description) VALUES (
  'view_cutover',
  'See the go-live cutover reconcile. Manager and Owner. The screen is read-only and does not turn Shopify stock sync on.'
);

INSERT INTO role_permissions (role_id, permission_code)
SELECT id, 'view_cutover' FROM roles WHERE code IN ('owner', 'manager');
