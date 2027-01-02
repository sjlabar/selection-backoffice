-- Courier tracking cron, and the Leopards final return wording.
-- Plain Postgres. This migration does not call a courier.
--
-- Hostinger cron calls a secret-protected URL. The run trigger may now be
-- 'cron' as well as 'cli' and 'app'.
--
-- Leopards reports the finished return as "Return To Sender". That wording
-- was unmapped, so those parcels stayed in transit. "Ready for Return" and
-- "Return to Origin" stay unmapped: a parcel with "Ready for Return" was
-- later delivered. Live may already have the verified map row from a manual
-- insert, so the insert is idempotent.

ALTER TABLE courier_tracking_sync_runs
  DROP CONSTRAINT courier_tracking_sync_runs_trigger;

ALTER TABLE courier_tracking_sync_runs
  ADD CONSTRAINT courier_tracking_sync_runs_trigger CHECK (trigger IN ('cli', 'app', 'cron'));

COMMENT ON TABLE courier_tracking_sync_runs IS
  'One pass of pnpm couriers:sync-tracking, or GET/POST /api/couriers/cron/tracking. It does not book or cancel.';

INSERT INTO courier_status_map (
  courier_id, courier_status_raw, mapped_status, match_kind, is_verified, notes
)
SELECT
  c.id,
  'Return To Sender',
  'returned',
  'exact',
  true,
  'Leopards final return event. Ready for Return and Return to Origin are not mapped.'
FROM couriers AS c
WHERE c.code = 'leopards'
ON CONFLICT ON CONSTRAINT courier_status_map_key DO NOTHING;

UPDATE courier_status_map AS m
SET is_verified = true
FROM couriers AS c
WHERE m.courier_id = c.id
  AND c.code = 'leopards'
  AND m.status_norm = 'return to sender'
  AND m.match_kind = 'exact'
  AND m.mapped_status = 'returned'
  AND NOT m.is_verified;

-- Events stored before the map row keep mapped_status null until it is filled.
UPDATE shipment_tracking_events AS e
SET mapped_status = 'returned'
FROM shipments AS s
JOIN couriers AS c ON c.id = s.courier_id
WHERE e.shipment_id = s.id
  AND c.code = 'leopards'
  AND lower(btrim(e.courier_status_raw)) = 'return to sender'
  AND e.mapped_status IS NULL;

UPDATE courier_status_reviews AS r
SET
  status = 'mapped',
  mapped_status = 'returned',
  resolved_by = u.id,
  resolved_at = now(),
  notes = coalesce(r.notes, 'Mapped by migration 035. Leopards Return To Sender is returned.')
FROM couriers AS c
JOIN users AS u ON u.email = 'dispatch.placeholder@selection.pk'
WHERE r.courier_id = c.id
  AND c.code = 'leopards'
  AND r.status_norm = 'return to sender'
  AND r.status = 'open';

DO $$
DECLARE
  v_actor bigint;
  v_ship bigint;
BEGIN
  SELECT id INTO v_actor
  FROM users
  WHERE email = 'dispatch.placeholder@selection.pk';

  IF v_actor IS NULL THEN
    RETURN;
  END IF;

  FOR v_ship IN
    SELECT DISTINCT e.shipment_id
    FROM shipment_tracking_events AS e
    JOIN shipments AS s ON s.id = e.shipment_id
    JOIN couriers AS c ON c.id = s.courier_id
    WHERE c.code = 'leopards'
      AND e.mapped_status = 'returned'
      AND lower(btrim(e.courier_status_raw)) = 'return to sender'
      AND s.status IN ('picked_up', 'in_transit', 'out_for_delivery')
  LOOP
    BEGIN
      PERFORM apply_tracking_status(v_ship, v_actor);
    EXCEPTION WHEN OTHERS THEN
      -- The next tracking sync tries again. A stock or order block stays stored.
      NULL;
    END;
  END LOOP;
END;
$$;
