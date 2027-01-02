-- M&P tracking wordings from the public CNTracking feed and the COD API manual.
-- Plain Postgres. This migration does not call a courier.
--
-- Shared rows already map Booked, Delivered, and Return to Shipper. M&P uses
-- its own spellings: In-transit, Out-for-Delivery, and a final
-- "Return to Vendor/Return to Shipper". Failed Delivered and Unsuccessful
-- Delivery Attempt are not delivered. Intermediate "Return – …" scans stay
-- in transit. Only the final return-to-shipper wording is returned.
-- Unknown wordings still go to the review list. Inserts are idempotent.

INSERT INTO courier_status_map (
  courier_id, courier_status_raw, mapped_status, match_kind, is_verified, notes
)
SELECT
  c.id,
  v.raw,
  v.mapped::shipment_status,
  'exact',
  true,
  v.notes
FROM couriers AS c
CROSS JOIN (
  VALUES
    ('Booked', 'booked', 'M&P booking scan.'),
    ('In-transit', 'in_transit', 'M&P hyphenated in-transit wording.'),
    ('Arrived at OPS Facility', 'picked_up', 'M&P origin hub arrival after booking.'),
    ('Reached at Destination', 'in_transit', 'M&P destination city arrival.'),
    ('Out-for-Delivery', 'out_for_delivery', 'M&P hyphenated out-for-delivery wording.'),
    ('Unsuccessful Delivery Attempt', 'out_for_delivery', 'Failed attempt. Not delivered.'),
    ('Hold for Advice', 'out_for_delivery', 'Held after a failed attempt. Not delivered.'),
    ('Re-Attempt Advice', 'out_for_delivery', 'Shipper asked for another attempt. Not delivered.'),
    ('Failed Delivered', 'out_for_delivery', 'Delivery cancelled. Not delivered.'),
    ('Return – In Transit', 'in_transit', 'Return journey. Not yet returned to the shipper.'),
    ('Return - In Transit', 'in_transit', 'Hyphen spelling of the return-in-transit scan.'),
    ('Return – Reached at Origin', 'in_transit', 'Return reached origin. Not yet returned to the shipper.'),
    ('Return - Reached at Origin', 'in_transit', 'Hyphen spelling of return reached origin.'),
    ('Return – Out For Delivery', 'in_transit', 'Return out for delivery to the shipper. Not yet returned.'),
    ('Return - Out For Delivery', 'in_transit', 'Hyphen spelling of return out for delivery.'),
    ('Return to Vendor/Return to Shipper', 'returned', 'M&P final return to the shipper.'),
    ('Return to Vendor', 'returned', 'M&P final return wording.'),
    ('Delivered', 'delivered', 'M&P delivered scan.')
) AS v(raw, mapped, notes)
WHERE c.code = 'mnp'
ON CONFLICT ON CONSTRAINT courier_status_map_key DO NOTHING;

UPDATE courier_status_map AS m
SET is_verified = true
FROM couriers AS c,
     (
       VALUES
         ('booked', 'booked'),
         ('in-transit', 'in_transit'),
         ('arrived at ops facility', 'picked_up'),
         ('reached at destination', 'in_transit'),
         ('out-for-delivery', 'out_for_delivery'),
         ('unsuccessful delivery attempt', 'out_for_delivery'),
         ('hold for advice', 'out_for_delivery'),
         ('re-attempt advice', 'out_for_delivery'),
         ('failed delivered', 'out_for_delivery'),
         ('return – in transit', 'in_transit'),
         ('return - in transit', 'in_transit'),
         ('return – reached at origin', 'in_transit'),
         ('return - reached at origin', 'in_transit'),
         ('return – out for delivery', 'in_transit'),
         ('return - out for delivery', 'in_transit'),
         ('return to vendor/return to shipper', 'returned'),
         ('return to vendor', 'returned'),
         ('delivered', 'delivered')
     ) AS v(status_norm, mapped)
WHERE m.courier_id = c.id
  AND c.code = 'mnp'
  AND m.match_kind = 'exact'
  AND m.status_norm = v.status_norm
  AND m.mapped_status = v.mapped::shipment_status
  AND NOT m.is_verified;

UPDATE shipment_tracking_events AS e
SET mapped_status = m.mapped_status
FROM shipments AS s,
     couriers AS c,
     courier_status_map AS m
WHERE e.shipment_id = s.id
  AND c.id = s.courier_id
  AND m.courier_id = c.id
  AND c.code = 'mnp'
  AND m.match_kind = 'exact'
  AND m.is_verified
  AND lower(btrim(e.courier_status_raw)) = m.status_norm
  AND e.mapped_status IS NULL;

UPDATE courier_status_reviews AS r
SET
  status = 'mapped',
  mapped_status = m.mapped_status,
  resolved_by = u.id,
  resolved_at = now(),
  notes = coalesce(r.notes, 'Mapped by migration 038. M&P tracking wording.')
FROM couriers AS c,
     courier_status_map AS m,
     users AS u
WHERE r.courier_id = c.id
  AND m.courier_id = c.id
  AND c.code = 'mnp'
  AND m.match_kind = 'exact'
  AND m.is_verified
  AND r.status_norm = m.status_norm
  AND r.status = 'open'
  AND u.email = 'dispatch.placeholder@selection.pk';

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
    WHERE c.code = 'mnp'
      AND e.source = 'api'
      AND e.mapped_status IS NOT NULL
      AND s.status IN ('booked', 'picked_up', 'in_transit', 'out_for_delivery')
  LOOP
    BEGIN
      PERFORM apply_tracking_status(v_ship, v_actor);
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END LOOP;
END;
$$;
