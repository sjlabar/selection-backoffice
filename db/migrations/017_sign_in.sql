-- Sign-in. Username or phone, argon2id password hash, database sessions.
-- A person can hold more than one role (user_roles). users.role_id stays as the
-- primary role (lowest sort_order) so older rows and functions still have a role.
-- Permission checks use the union of the person's roles.
-- Plain Postgres. No extensions. No password is stored in this file.

ALTER TABLE users DROP CONSTRAINT users_email_format;
ALTER TABLE users DROP CONSTRAINT users_email_lowercase;
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_email_format CHECK (
  email IS NULL OR email ~ '^[^@[:space:]]+@[^@[:space:]]+$'
);
ALTER TABLE users ADD CONSTRAINT users_email_lowercase CHECK (
  email IS NULL OR email = lower(email)
);

ALTER TABLE users
  ADD COLUMN username text,
  ADD COLUMN phone text,
  ADD COLUMN password_hash text,
  ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
  ADD COLUMN password_changed_at timestamptz,
  ADD COLUMN failed_login_count integer NOT NULL DEFAULT 0,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN can_sign_in boolean NOT NULL DEFAULT true;

UPDATE users
SET username = split_part(email, '@', 1)
WHERE username IS NULL
  AND email IS NOT NULL;

ALTER TABLE users ALTER COLUMN username SET NOT NULL;

ALTER TABLE users
  ADD CONSTRAINT users_username_key UNIQUE (username),
  ADD CONSTRAINT users_username_format CHECK (
    username = lower(username) AND username ~ '^[a-z][a-z0-9._-]{2,40}$'
  ),
  ADD CONSTRAINT users_phone_key UNIQUE (phone),
  ADD CONSTRAINT users_phone_format CHECK (phone IS NULL OR phone ~ '^03[0-9]{9}$'),
  ADD CONSTRAINT users_password_hash_argon2id CHECK (
    password_hash IS NULL OR password_hash LIKE '$argon2id$%'
  ),
  ADD CONSTRAINT users_password_hash_not_blank CHECK (
    password_hash IS NULL OR btrim(password_hash) <> ''
  ),
  ADD CONSTRAINT users_failed_login_count_nonneg CHECK (failed_login_count >= 0);

UPDATE users
SET can_sign_in = false
WHERE kind = 'bot'
   OR email LIKE '%.placeholder@selection.pk';

COMMENT ON TABLE users IS
  'A person who can sign in, or a system user (can_sign_in false) used by import commands. Password hashes are argon2id. There is no public sign-up.';
COMMENT ON COLUMN users.username IS 'Sign-in name. Lower case. Not an email.';
COMMENT ON COLUMN users.phone IS 'Optional Pakistan mobile, also a sign-in name. 03XXXXXXXXX.';
COMMENT ON COLUMN users.password_hash IS 'argon2id PHC string. Null means this row cannot sign in.';
COMMENT ON COLUMN users.must_change_password IS 'Set when the Owner gives a temporary password. Cleared when the person chooses their own.';
COMMENT ON COLUMN users.can_sign_in IS 'False for import placeholder users and bots. They are not accounts.';
COMMENT ON COLUMN users.role_id IS
  'Primary role, the one with the lowest sort_order. The full set is user_roles. Kept in sync by trigger.';

CREATE TABLE user_roles (
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role_id bigint NOT NULL REFERENCES roles (id),
  PRIMARY KEY (user_id, role_id)
);

CREATE INDEX user_roles_role_id_idx ON user_roles (role_id);

COMMENT ON TABLE user_roles IS
  'Roles held by a person. Permissions are the union. One person can be Accountant and Warehouse.';

INSERT INTO user_roles (user_id, role_id)
SELECT id, role_id FROM users
ON CONFLICT DO NOTHING;

CREATE FUNCTION users_ensure_role_membership() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO user_roles (user_id, role_id)
  VALUES (NEW.id, NEW.role_id)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER users_ensure_role_membership
  AFTER INSERT OR UPDATE OF role_id ON users
  FOR EACH ROW
  EXECUTE FUNCTION users_ensure_role_membership();

CREATE FUNCTION user_roles_reject_last_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_setting('selection.allow_empty_roles', true) = '1' THEN
    RETURN OLD;
  END IF;
  IF (SELECT count(*) FROM user_roles WHERE user_id = OLD.user_id) <= 1 THEN
    RAISE EXCEPTION 'a user needs at least one role'
      USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER user_roles_reject_last_delete
  BEFORE DELETE ON user_roles
  FOR EACH ROW
  EXECUTE FUNCTION user_roles_reject_last_delete();

CREATE FUNCTION user_roles_sync_primary() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user bigint;
  v_role bigint;
BEGIN
  v_user := coalesce(NEW.user_id, OLD.user_id);
  SELECT ur.role_id
    INTO v_role
  FROM user_roles AS ur
  JOIN roles AS r ON r.id = ur.role_id
  WHERE ur.user_id = v_user
  ORDER BY r.sort_order
  LIMIT 1;
  IF v_role IS NOT NULL THEN
    UPDATE users
    SET role_id = v_role
    WHERE id = v_user
      AND role_id IS DISTINCT FROM v_role;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER user_roles_sync_primary
  AFTER INSERT OR DELETE ON user_roles
  FOR EACH ROW
  EXECUTE FUNCTION user_roles_sync_primary();

CREATE TABLE sessions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  csrf_token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,

  CONSTRAINT sessions_token_hash_key UNIQUE (token_hash),
  CONSTRAINT sessions_token_hash_format CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT sessions_csrf_not_blank CHECK (length(btrim(csrf_token)) >= 20),
  CONSTRAINT sessions_expires_after_create CHECK (expires_at > created_at)
);

CREATE INDEX sessions_user_id_idx ON sessions (user_id);

COMMENT ON TABLE sessions IS
  'Server-side sessions. The cookie stores the raw token. The database stores its SHA-256. 12 hours, then it expires.';
COMMENT ON COLUMN sessions.csrf_token IS
  'Synchronizer token copied into forms. Not the session token.';

CREATE TABLE login_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  identifier text NOT NULL,
  succeeded boolean NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT login_attempts_identifier_not_blank CHECK (btrim(identifier) <> '')
);

CREATE INDEX login_attempts_lookup_idx ON login_attempts (identifier, attempted_at DESC);

COMMENT ON TABLE login_attempts IS
  'Sign-in attempts by username or phone. Five failures in 15 minutes locks the next try for 15 minutes.';

CREATE OR REPLACE FUNCTION user_role_code(p_user_id bigint) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT r.code
  FROM users AS u
  JOIN user_roles AS ur ON ur.user_id = u.id
  JOIN roles AS r ON r.id = ur.role_id AND r.is_active
  WHERE u.id = p_user_id
    AND u.is_active
  ORDER BY r.sort_order
  LIMIT 1;
$$;

COMMENT ON FUNCTION user_role_code(bigint) IS
  'Highest role by sort_order (Owner, then Manager, then the rest). Self-approval treats Owner as that code.';

CREATE OR REPLACE FUNCTION user_has_permission(p_user_id bigint, p_permission text) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM users AS u
    JOIN user_roles AS ur ON ur.user_id = u.id
    JOIN role_permissions AS rp ON rp.role_id = ur.role_id
    WHERE u.id = p_user_id
      AND u.is_active
      AND rp.permission_code = p_permission
  );
$$;

COMMENT ON FUNCTION user_has_permission(bigint, text) IS
  'True when any of the user''s roles has the permission.';

CREATE FUNCTION user_has_role(p_user_id bigint, p_role text) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM users AS u
    JOIN user_roles AS ur ON ur.user_id = u.id
    JOIN roles AS r ON r.id = ur.role_id AND r.is_active
    WHERE u.id = p_user_id
      AND u.is_active
      AND r.code = p_role
  );
$$;

CREATE OR REPLACE FUNCTION expense_actor_role(p_actor bigint) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  v_role := user_role_code(p_actor);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  RETURN v_role;
END;
$$;

-- Warehouse packing sets selection.pack_write in the same transaction.
-- Lot edits do not, so a warehouse sign-in cannot open or change a lot.
CREATE OR REPLACE FUNCTION production_require_manage(p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF user_has_role(p_actor, 'owner') OR user_has_role(p_actor, 'manager') THEN
    RETURN;
  END IF;
  IF user_has_role(p_actor, 'warehouse')
    AND current_setting('selection.pack_write', true) = '1'
  THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'only a manager or the owner can change a production lot'
    USING ERRCODE = '55000';
END;
$$;

CREATE OR REPLACE FUNCTION approve_packing_line_cost(p_line_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_line lot_packing_lines%ROWTYPE;
  v_batch lot_packing_batches%ROWTYPE;
BEGIN
  IF NOT (user_has_role(p_actor, 'owner') OR user_has_role(p_actor, 'manager')) THEN
    RAISE EXCEPTION 'only a manager or the owner can approve a typed SKU cost'
      USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_line FROM lot_packing_lines WHERE id = p_line_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that packing line does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_line.cost_entered_by = p_actor AND NOT user_has_role(p_actor, 'owner') THEN
    RAISE EXCEPTION 'the approver has to be a different person, unless they are the owner'
      USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_batch FROM lot_packing_batches WHERE id = v_line.batch_id;
  IF v_line.cost_status <> 'submitted' THEN
    RAISE EXCEPTION 'only a submitted SKU cost can be approved' USING ERRCODE = '55000';
  END IF;
  IF v_batch.status <> 'stocked' THEN
    RAISE EXCEPTION 'stock the batch before the typed cost is approved' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    UPDATE lot_packing_lines
    SET cost_status = 'approved',
        cost_approved_by = p_actor,
        cost_approved_at = now()
    WHERE id = p_line_id;
    INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, production_lot_id, changed_by, note)
    VALUES (
      v_line.sku_id,
      v_line.unit_cost,
      v_batch.packed_date,
      'production_lot',
      v_batch.lot_id,
      p_actor,
      'Typed at packing, batch ' || v_batch.batch_no
    )
    ON CONFLICT ON CONSTRAINT sku_cost_history_sku_from_key DO NOTHING;
    PERFORM production_audit(
      'lot_packing_lines', p_line_id, 'update',
      jsonb_build_object('cost_status', 'submitted'),
      jsonb_build_object('cost_status', 'approved'),
      NULL, p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION approve_packing_line_cost(bigint, bigint) IS
  'Owner or manager approval copies the typed cost into sku_cost_history. Not the person who typed it, unless they are the owner.';

UPDATE roles
SET is_placeholder = false,
    description = CASE code
      WHEN 'owner' THEN 'Cost, profit, approvals, and user administration.'
      WHEN 'manager' THEN 'Approvals and day-to-day oversight. No cost or profit.'
      WHEN 'accountant' THEN 'Payments, expenses, parties, and production charges.'
      WHEN 'warehouse' THEN 'Stock, dispatch, returns scan, and packing batches.'
      WHEN 'order_team' THEN 'Orders and dispatch booking.'
      ELSE description
    END
WHERE code IN ('owner', 'manager', 'accountant', 'warehouse', 'order_team');

COMMENT ON TABLE roles IS
  'Staff roles. A person can hold more than one. Not an enum, so a role can be added without a schema change.';

UPDATE permissions
SET description = 'See bill-line cost, lot cost, SKU cost, and margins. Owner only.'
WHERE code = 'view_cost_and_profit';

UPDATE permissions
SET description = 'Approve expenses, stock, counts, SKU cost, and duplicates. Owner and Manager. Not your own row, unless you are the Owner.'
WHERE code = 'approve';

UPDATE permissions
SET description = 'See the cutover reconcile. Owner and Manager.'
WHERE code = 'view_cutover';

INSERT INTO permissions (code, description) VALUES
  ('view_home', 'See the home queues for this person''s work.'),
  ('manage_users', 'Add staff, set roles, deactivate, and set a temporary password. Owner only.'),
  ('set_party_opening', 'Change a party opening balance. Owner only.'),
  ('view_orders', 'See the order list and order detail.'),
  ('edit_orders', 'Enter and change orders.'),
  ('view_products', 'See products and SKUs.'),
  ('view_stock', 'See stock on hand and movements.'),
  ('adjust_stock', 'Request a stock adjustment.'),
  ('count_stock', 'Record and submit an opening count.'),
  ('view_dispatch', 'See dispatch, booking, and loadsheets.'),
  ('book_dispatch', 'Book a CN and build a loadsheet.'),
  ('hand_over_dispatch', 'Hand a loadsheet or a hand delivery over.'),
  ('view_returns', 'See the returns scan and the not-found queue.'),
  ('scan_returns', 'Scan a return and save a receipt.'),
  ('view_payments', 'See courier payments and statements.'),
  ('edit_payments', 'Mark a statement received and record a bank receipt.'),
  ('view_expenses', 'See expenses and monthly totals.'),
  ('edit_expenses', 'Enter, edit, and submit expenses.'),
  ('view_parties', 'See parties and the ledger.'),
  ('edit_parties', 'Enter parties, bills, and payments.'),
  ('manage_parties', 'Edit or void a party bill, and decide a duplicate. Owner and Manager.'),
  ('view_production', 'See production lots and packing batches.'),
  ('edit_production', 'Enter fabric, lot charges, supplier payments, and typed SKU cost.'),
  ('manage_production', 'Open and change production lots and stages. Owner and Manager.'),
  ('pack_production', 'Pack a batch and stock it in.'),
  ('view_import', 'See import runs.'),
  ('run_import', 'Run an import. Owner and Manager.');

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
FROM roles AS r
CROSS JOIN permissions AS p
WHERE r.code = 'owner'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
FROM roles AS r
JOIN permissions AS p ON p.code = ANY (ARRAY[
  'view_home', 'approve', 'view_orders', 'edit_orders', 'view_products', 'view_stock',
  'adjust_stock', 'count_stock', 'view_dispatch', 'book_dispatch', 'hand_over_dispatch',
  'view_returns', 'view_payments', 'edit_payments', 'view_expenses', 'view_parties',
  'edit_parties', 'manage_parties', 'view_production', 'edit_production', 'manage_production',
  'pack_production', 'view_import', 'run_import', 'view_cutover'
])
WHERE r.code = 'manager'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
FROM roles AS r
JOIN permissions AS p ON p.code = ANY (ARRAY[
  'view_home', 'view_orders', 'view_payments', 'edit_payments', 'view_expenses',
  'edit_expenses', 'view_parties', 'edit_parties', 'view_production', 'edit_production',
  'view_import'
])
WHERE r.code = 'accountant'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
FROM roles AS r
JOIN permissions AS p ON p.code = ANY (ARRAY[
  'view_home', 'view_products', 'view_stock', 'adjust_stock', 'count_stock',
  'view_dispatch', 'book_dispatch', 'hand_over_dispatch', 'view_returns', 'scan_returns',
  'view_production', 'pack_production', 'view_import'
])
WHERE r.code = 'warehouse'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
FROM roles AS r
JOIN permissions AS p ON p.code = ANY (ARRAY[
  'view_home', 'view_orders', 'edit_orders', 'view_products', 'view_dispatch',
  'book_dispatch', 'view_import'
])
WHERE r.code = 'order_team'
ON CONFLICT DO NOTHING;

COMMENT ON TABLE role_permissions IS
  'Capabilities for each role. A person with several roles has the union. Keep this in step with src/lib/permissions.ts.';
