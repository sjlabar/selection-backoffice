-- PostEx tracking wordings and history codes.
-- Plain Postgres. This migration does not call a courier.
--
-- Codes and names come from PostEx Merchant API Integration Guide v4.1.9:
-- history codes 0001-0008 and 0013, and get-order-status names. Live scans also
-- print city-specific messages such as "At ASA HUB Warehouse" and
-- "Departed to LAHORE". Intermediate return scans stay in transit. Only the
-- official Returned codes and the final Returned wording mark a parcel returned.
-- Unknown wordings still go to the review list. Inserts are idempotent.

INSERT INTO courier_status_map (
  courier_id, courier_status_raw, mapped_status, match_kind, is_verified, notes
)
SELECT
  c.id,
  v.raw,
  v.mapped::shipment_status,
  v.kind,
  true,
  v.notes
FROM couriers AS c
CROSS JOIN (
  VALUES
    ('0001', 'booked', 'exact', 'Guide v4.1.9: At Merchant''s Warehouse.'),
    ('0002', 'returned', 'exact', 'Guide v4.1.9 history code 0002 is Returned.'),
    ('0003', 'in_transit', 'exact', 'Guide v4.1.9: At PostEx Warehouse.'),
    ('0004', 'in_transit', 'exact', 'Guide v4.1.9: Package on Route.'),
    ('0005', 'delivered', 'exact', 'Guide v4.1.9: Delivered.'),
    ('0006', 'returned', 'exact', 'Guide v4.1.9 history code 0006 is Returned.'),
    ('0007', 'returned', 'exact', 'Guide v4.1.9 history code 0007 is Returned.'),
    ('0008', 'out_for_delivery', 'exact', 'Guide v4.1.9: Delivery Under Review. Not delivered.'),
    ('0013', 'out_for_delivery', 'exact', 'Guide v4.1.9: Attempt Made. Not delivered.'),
    ('At Merchant''s Warehouse', 'booked', 'exact', 'Guide v4.1.9 history message for 0001.'),
    ('At Merchant’s Warehouse', 'booked', 'exact', 'Guide spelling with a curly apostrophe.'),
    ('At PostEx Warehouse', 'in_transit', 'exact', 'Guide v4.1.9 history message for 0003.'),
    ('Package on Route', 'in_transit', 'exact', 'Guide v4.1.9 history message for 0004.'),
    ('Package on Root', 'in_transit', 'exact', 'Guide v4.1.9 printed this typo for Package on Route.'),
    ('Delivered', 'delivered', 'exact', 'Guide v4.1.9 history message for 0005.'),
    ('Delivered to Customer', 'delivered', 'exact', 'Live PostEx delivered wording.'),
    ('Returned', 'returned', 'exact', 'Guide v4.1.9 history message for 0002, 0006, and 0007.'),
    ('Delivery Under Review', 'out_for_delivery', 'exact', 'Guide v4.1.9 history message for 0008.'),
    ('Attempt Made', 'out_for_delivery', 'prefix', 'Guide v4.1.9: Attempt Made: Reason Here.'),
    ('Unbooked', 'booked', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('Booked', 'booked', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('PostEx WareHouse', 'in_transit', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('PostEx Warehouse', 'in_transit', 'exact', 'Guide warehouse spelling.'),
    ('Out For Delivery', 'out_for_delivery', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('Un-Assigned By Me', 'cancelled', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('Picked By PostEx', 'picked_up', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('Out For Return', 'in_transit', 'exact', 'Guide v4.1.9: return journey, not yet returned.'),
    ('Attempted', 'out_for_delivery', 'exact', 'Guide v4.1.9 get-order-status. Not delivered.'),
    ('En-Route to PostEx warehouse', 'in_transit', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('En-Route to ', 'in_transit', 'prefix', 'Live PostEx current status, city follows.'),
    ('En-route to ', 'in_transit', 'prefix', 'Live PostEx current status, city follows.'),
    ('At ', 'booked', 'prefix', 'Live 0001 wording: At {store} Warehouse.'),
    ('Received at ', 'in_transit', 'prefix', 'Live 0003 wording: Received at {city} Warehouse.'),
    ('Departed to PostEx', 'picked_up', 'prefix', 'Live 0031: Departed to PostEx. Warehouse.'),
    ('Departed to ', 'in_transit', 'prefix', 'Live 0033: Departed to {city}.')
) AS v(raw, mapped, kind, notes)
WHERE c.code = 'postex'
ON CONFLICT ON CONSTRAINT courier_status_map_key DO NOTHING;
