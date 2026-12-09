-- Roles and users.
-- Plain Postgres. No extensions.
--
-- W1 (9 Dec 2026, 4:37 PM PKT): the owner has not finalised roles or logins.
-- The five rows below are the wireframe placeholders (11 / 12). They live in
-- tables, not a Postgres enum, so they can be renamed, added, or removed
-- without a schema change. Login columns wait until that decision.

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

CREATE TABLE roles (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL,
  name text NOT NULL,
  description text,
  sort_order smallint NOT NULL,
  is_placeholder boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT roles_code_key UNIQUE (code),
  CONSTRAINT roles_code_format CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT roles_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT roles_sort_order_key UNIQUE (sort_order)
);

CREATE TRIGGER roles_set_updated_at
  BEFORE UPDATE ON roles
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE roles IS
  'Who can do what. Placeholder rows until W1 is decided; not an enum.';

-- Named capabilities. Grant them by inserting role_permissions rows.
-- Confirmed so far: cost and profit for the Owner only; approvals by Owner / Manager.
CREATE TABLE permissions (
  code text PRIMARY KEY,
  description text NOT NULL,

  CONSTRAINT permissions_code_format CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT permissions_description_not_blank CHECK (btrim(description) <> '')
);

CREATE TABLE role_permissions (
  role_id bigint NOT NULL REFERENCES roles (id),
  permission_code text NOT NULL REFERENCES permissions (code),

  PRIMARY KEY (role_id, permission_code)
);

COMMENT ON TABLE permissions IS
  'Capabilities granted to roles. Add a row to introduce a capability.';
COMMENT ON TABLE role_permissions IS
  'Which placeholder role currently has which capability.';

CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL,
  display_name text NOT NULL,
  role_id bigint NOT NULL REFERENCES roles (id),
  kind text NOT NULL DEFAULT 'person',
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT users_email_key UNIQUE (email),
  CONSTRAINT users_email_lowercase CHECK (email = lower(email)),
  CONSTRAINT users_email_format CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  CONSTRAINT users_display_name_not_blank CHECK (btrim(display_name) <> ''),
  CONSTRAINT users_kind_check CHECK (kind IN ('person', 'bot'))
);

CREATE INDEX users_role_id_idx ON users (role_id);

CREATE TRIGGER users_set_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE users IS
  'A person or bot that writes data. No password column until logins are decided (W1).';
COMMENT ON COLUMN users.kind IS 'person or bot. Entity 1 includes both.';

INSERT INTO roles (code, name, description, sort_order, is_placeholder) VALUES
  ('owner', 'Owner', 'Placeholder. Cost, profit, and approvals.', 10, true),
  ('manager', 'Manager', 'Placeholder. Approvals. Cost and profit stay with the Owner.', 20, true),
  ('accountant', 'Accountant', 'Placeholder. Expenses and courier payments later.', 30, true),
  ('warehouse', 'Warehouse', 'Placeholder. Stock, dispatch, and returns scan later.', 40, true),
  ('order_team', 'Order team', 'Placeholder. Orders and manual entry later.', 50, true);

INSERT INTO permissions (code, description) VALUES
  (
    'view_cost_and_profit',
    'See cost and profit. Plan rule: Owner only, until W1 says otherwise.'
  ),
  (
    'approve',
    'Approve expenses, stock overrides, and other owner/manager actions. Placeholder until W1 splits these.'
  );

INSERT INTO role_permissions (role_id, permission_code)
SELECT id, 'view_cost_and_profit' FROM roles WHERE code = 'owner'
UNION ALL
SELECT id, 'approve' FROM roles WHERE code IN ('owner', 'manager');
