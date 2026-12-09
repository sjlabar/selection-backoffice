-- Append-only audit log (entity 3, drafted in 08).
-- One DATABASE_URL will own the tables on Hostinger, so a trigger blocks
-- UPDATE and DELETE instead of a second database role.

CREATE FUNCTION reject_append_only_mutation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name text NOT NULL,
  row_id bigint NOT NULL,
  action text NOT NULL,
  old_values jsonb,
  new_values jsonb,
  reason text,
  changed_by bigint REFERENCES users (id),
  changed_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT audit_log_action CHECK (action IN ('insert', 'update', 'void', 'restore', 'reverse')),
  CONSTRAINT audit_log_table_name_not_blank CHECK (btrim(table_name) <> '')
);

CREATE INDEX audit_log_row_idx ON audit_log (table_name, row_id, changed_at);

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW
  EXECUTE FUNCTION reject_append_only_mutation();

COMMENT ON TABLE audit_log IS
  'Append-only history of who changed what. Inserts only; corrections are new rows.';
