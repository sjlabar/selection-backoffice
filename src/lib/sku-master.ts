import { parseMoney } from "@/lib/import-skus";
import type { SqlClient } from "@/lib/import-run";
import { parseSkuCode, type ParsedSku } from "@/lib/sku";

export class SkuMasterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkuMasterError";
  }
}

export type SkuActor = {
  id: string;
  canSetCost: boolean;
};

export type CreateSkuInput = {
  skuCode: string;
  productName: string;
  notes: string;
  barcode: string;
  sellingPrice: string;
  unitCost: string;
};

export type UpdateSkuInput = {
  skuId: string;
  productName: string;
  notes: string;
  barcode: string;
  sellingPrice: string;
  unitCost: string;
  status: "active" | "discontinued";
};

export type SkuMasterRow = {
  sku_id: string;
  sku_code: string;
  colour_no: number | null;
  sku_status: string;
  is_legacy_code: boolean;
  notes: string | null;
  barcode: string | null;
  selling_price: string | null;
  product_id: string;
  product_code: string;
  product_name: string | null;
  product_type: string;
  unit_cost: string | null;
};

function blankToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseOptionalMoney(raw: string, label: string): string | null {
  if (raw.trim() === "") return null;
  const parsed = parseMoney(raw);
  if (!parsed.ok) throw new SkuMasterError(`${label} is a PKR amount of zero or more, with at most two decimal places.`);
  return parsed.amount;
}

function requireNewSelCode(raw: string): ParsedSku {
  const parsed = parseSkuCode(raw);
  if (!parsed) throw new SkuMasterError("The SKU code does not match the existing rules.");
  if (parsed.colourNo === 0) throw new SkuMasterError("Colour 0 is not a colour.");
  if (parsed.isLegacyCode || !parsed.skuCode.startsWith("SEL-")) {
    throw new SkuMasterError("New codes use the SEL- prefix only. Existing S##- codes stay valid.");
  }
  return parsed;
}

async function karachiToday(client: SqlClient): Promise<string> {
  const rows = await client.query<{ today: string }>(
    `SELECT to_char((now() AT TIME ZONE 'Asia/Karachi')::date, 'YYYY-MM-DD') AS today`,
  );
  return rows.rows[0]?.today ?? new Date().toISOString().slice(0, 10);
}

async function stockCount(client: SqlClient): Promise<number> {
  const rows = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM stock_movements");
  return rows.rows[0]?.count ?? 0;
}

async function writeAudit(
  client: SqlClient,
  input: {
    table: string;
    rowId: string;
    action: "insert" | "update";
    actorId: string;
    reason: string;
    oldValues?: Record<string, unknown> | null;
    newValues: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, reason, changed_by)
     VALUES ($1, $2::bigint, $3, $4::jsonb, $5::jsonb, $6, $7::bigint)`,
    [
      input.table,
      input.rowId,
      input.action,
      input.oldValues ? JSON.stringify(input.oldValues) : null,
      JSON.stringify(input.newValues),
      input.reason,
      input.actorId,
    ],
  );
}

async function colourShape(
  client: SqlClient,
  productId: string,
): Promise<{ plain: boolean; numbered: boolean }> {
  const rows = await client.query<{ plain: boolean; numbered: boolean }>(
    `SELECT bool_or(colour_no IS NULL) AS plain, bool_or(colour_no IS NOT NULL) AS numbered
     FROM skus WHERE product_id = $1`,
    [productId],
  );
  return { plain: rows.rows[0]?.plain === true, numbered: rows.rows[0]?.numbered === true };
}

export async function listProductChoices(client: SqlClient): Promise<{ product_code: string; name: string | null }[]> {
  const rows = await client.query<{ product_code: string; name: string | null }>(
    `SELECT product_code, name FROM products ORDER BY product_code`,
  );
  return rows.rows;
}

export async function getSkuMaster(client: SqlClient, skuId: string, includeCost: boolean): Promise<SkuMasterRow | null> {
  const rows = await client.query<SkuMasterRow>(
    `SELECT
       s.id::text AS sku_id,
       s.sku_code,
       s.colour_no,
       s.status::text AS sku_status,
       s.is_legacy_code,
       s.notes,
       s.barcode,
       s.selling_price::text AS selling_price,
       p.id::text AS product_id,
       p.product_code,
       p.name AS product_name,
       p.product_type,
       CASE WHEN $2::boolean THEN c.unit_cost::text ELSE NULL END AS unit_cost
     FROM skus AS s
     JOIN products AS p ON p.id = s.product_id
     LEFT JOIN sku_current_cost AS c ON c.sku_id = s.id AND $2::boolean
     WHERE s.id = $1::bigint`,
    [skuId, includeCost],
  );
  return rows.rows[0] ?? null;
}

export async function createSku(
  client: SqlClient,
  actor: SkuActor,
  input: CreateSkuInput,
): Promise<{ skuId: string; skuCode: string; warning: string | null }> {
  const parsed = requireNewSelCode(input.skuCode);
  const sellingPrice = parseOptionalMoney(input.sellingPrice, "Selling price");
  const unitCost = actor.canSetCost ? parseOptionalMoney(input.unitCost, "Cost") : null;
  if (!actor.canSetCost && input.unitCost.trim() !== "") {
    throw new SkuMasterError("Only the Owner can set SKU cost.");
  }
  const barcode = blankToNull(input.barcode);
  const notes = blankToNull(input.notes);
  const productName = blankToNull(input.productName);

  const existingSku = await client.query<{ id: string }>("SELECT id::text AS id FROM skus WHERE sku_code = $1", [
    parsed.skuCode,
  ]);
  if (existingSku.rows[0]) throw new SkuMasterError(`SKU ${parsed.skuCode} already exists.`);

  const stockBefore = await stockCount(client);
  const product = await client.query<{ id: string; name: string | null }>(
    `INSERT INTO products (product_code, design_code, product_type, name, is_legacy_code, notes)
     VALUES ($1, $2, 'unstitched', $3, false, $4)
     ON CONFLICT (product_code) DO NOTHING
     RETURNING id::text AS id, name`,
    [parsed.productCode, parsed.designCode, productName, notes],
  );
  let productId = product.rows[0]?.id ?? null;
  const createdProduct = Boolean(productId);
  if (!productId) {
    const found = await client.query<{ id: string; name: string | null; is_legacy_code: boolean }>(
      "SELECT id::text AS id, name, is_legacy_code FROM products WHERE product_code = $1",
      [parsed.productCode],
    );
    productId = found.rows[0]?.id ?? null;
    if (!productId) throw new SkuMasterError(`Product ${parsed.productCode} was not created.`);
    if (found.rows[0]?.is_legacy_code) {
      throw new SkuMasterError("That product uses a legacy code. Add colours only on SEL- products.");
    }
    if (productName && !found.rows[0]?.name) {
      await client.query(`UPDATE products SET name = $2 WHERE id = $1::bigint`, [productId, productName]);
    }
  } else {
    await writeAudit(client, {
      table: "products",
      rowId: productId,
      action: "insert",
      actorId: actor.id,
      reason: "Created with a new SKU.",
      newValues: { product_code: parsed.productCode, name: productName },
    });
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO skus (
       product_id, sku_code, colour_no, size_code, status, is_legacy_code, notes, barcode, selling_price, created_by
     ) VALUES ($1, $2, $3, NULL, 'active', false, $4, $5, $6, $7::bigint)
     RETURNING id::text AS id`,
    [productId, parsed.skuCode, parsed.colourNo, notes, barcode, sellingPrice, actor.id],
  );
  const skuId = inserted.rows[0]?.id;
  if (!skuId) throw new SkuMasterError("The SKU was not created.");

  if (unitCost) {
    const today = await karachiToday(client);
    const cost = await client.query<{ id: string }>(
      `INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, changed_by, note)
       VALUES ($1, $2, $3::date, 'manual', $4::bigint, $5)
       RETURNING id::text AS id`,
      [skuId, unitCost, today, actor.id, "Set when the SKU was created."],
    );
    const costId = cost.rows[0]?.id;
    if (costId) {
      await writeAudit(client, {
        table: "sku_cost_history",
        rowId: costId,
        action: "insert",
        actorId: actor.id,
        reason: "Opening cost for a new SKU.",
        newValues: { sku_id: skuId, unit_cost: unitCost, effective_from: today },
      });
    }
  }

  await writeAudit(client, {
    table: "skus",
    rowId: skuId,
    action: "insert",
    actorId: actor.id,
    reason: createdProduct ? "Created a product and SKU." : "Added a colour to an existing product.",
    newValues: {
      sku_code: parsed.skuCode,
      product_code: parsed.productCode,
      colour_no: parsed.colourNo,
      selling_price: sellingPrice,
      barcode,
    },
  });

  const stockAfter = await stockCount(client);
  if (stockAfter !== stockBefore) {
    throw new SkuMasterError("Creating a SKU posted a stock movement. That is not allowed.");
  }

  const shape = await colourShape(client, productId);
  const warning =
    shape.plain && shape.numbered
      ? "This product now has a single-colour SKU and numbered colours. Both stay. A person decides which one is right."
      : null;
  return { skuId, skuCode: parsed.skuCode, warning };
}

export async function updateSku(client: SqlClient, actor: SkuActor, input: UpdateSkuInput): Promise<void> {
  const current = await getSkuMaster(client, input.skuId, actor.canSetCost);
  if (!current) throw new SkuMasterError("That SKU was not found.");

  const sellingPrice = parseOptionalMoney(input.sellingPrice, "Selling price");
  const barcode = blankToNull(input.barcode);
  const notes = blankToNull(input.notes);
  const productName = blankToNull(input.productName);
  if (input.status !== "active" && input.status !== "discontinued") {
    throw new SkuMasterError("Status is active or discontinued.");
  }

  let unitCost: string | null = null;
  if (input.unitCost.trim() !== "") {
    if (!actor.canSetCost) throw new SkuMasterError("Only the Owner can set SKU cost.");
    unitCost = parseOptionalMoney(input.unitCost, "Cost");
  }

  await client.query(`UPDATE products SET name = $2 WHERE id = $1::bigint`, [current.product_id, productName]);
  await client.query(
    `UPDATE skus
     SET notes = $2, barcode = $3, selling_price = $4, status = $5::sku_status
     WHERE id = $1::bigint`,
    [input.skuId, notes, barcode, sellingPrice, input.status],
  );

  if (unitCost && unitCost !== current.unit_cost) {
    const today = await karachiToday(client);
    try {
      const cost = await client.query<{ id: string }>(
        `INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, changed_by, note)
         VALUES ($1, $2, $3::date, 'manual', $4::bigint, $5)
         RETURNING id::text AS id`,
        [input.skuId, unitCost, today, actor.id, "Cost change from the SKU screen."],
      );
      const costId = cost.rows[0]?.id;
      if (costId) {
        await writeAudit(client, {
          table: "sku_cost_history",
          rowId: costId,
          action: "insert",
          actorId: actor.id,
          reason: "New cost history row.",
          newValues: { sku_id: input.skuId, unit_cost: unitCost, effective_from: today },
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("sku_cost_history_sku_from_key")) {
        throw new SkuMasterError("Cost already has a row for today. A second change waits until tomorrow.");
      }
      throw error;
    }
  }

  await writeAudit(client, {
    table: "skus",
    rowId: input.skuId,
    action: "update",
    actorId: actor.id,
    reason: input.status === "discontinued" && current.sku_status !== "discontinued" ? "Discontinued." : "Edited descriptive fields.",
    oldValues: {
      product_name: current.product_name,
      notes: current.notes,
      barcode: current.barcode,
      selling_price: current.selling_price,
      status: current.sku_status,
    },
    newValues: {
      sku_code: current.sku_code,
      product_name: productName,
      notes,
      barcode,
      selling_price: sellingPrice,
      status: input.status,
    },
  });
}

export function skuMasterError(err: unknown): string {
  if (err instanceof SkuMasterError) return err.message;
  if (!(err instanceof Error)) return "Could not save the SKU.";
  const pg = err as Error & { code?: string };
  if (pg.code === "23505") {
    if (err.message.includes("sku_code")) return "That SKU code already exists.";
    if (err.message.includes("barcode")) return "That barcode is already on another SKU.";
    if (err.message.includes("product_colour")) return "That product already has this colour.";
    return "That SKU conflicts with a row already stored.";
  }
  const first = err.message.split("\n")[0] ?? "";
  if (first.includes("already an alias") || first.includes("does not match")) return first;
  return "Could not save the SKU.";
}
