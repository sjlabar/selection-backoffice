import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { createSku, getSkuMaster, SkuMasterError, updateSku } from "../src/lib/sku-master";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("SKU master screens", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-sku-master-test" });

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
    await client.query("SAVEPOINT clean");
  });

  afterEach(async () => {
    await client.query("ROLLBACK TO SAVEPOINT clean");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  async function userId(username: string): Promise<string> {
    const rows = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE username = $1", [username]);
    const id = rows.rows[0]?.id;
    assert.ok(id, username);
    return id;
  }

  it("creates a SEL- SKU, posts no stock, and records the signed-in user", async () => {
    const owner = await userId("example.owner");
    const stockBefore = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM stock_movements");
    const created = await createSku(
      client,
      { id: owner, canSetCost: true },
      {
        skuCode: "sel-9010a-2",
        productName: "EXAMPLE: master create",
        notes: "EXAMPLE: sku master",
        barcode: "",
        sellingPrice: "3200",
        unitCost: "1750",
      },
    );
    assert.equal(created.skuCode, "SEL-9010A-2");
    const sku = await getSkuMaster(client, created.skuId, true);
    assert.equal(sku?.product_code, "SEL-9010A");
    assert.equal(sku?.colour_no, 2);
    assert.equal(sku?.selling_price, "3200.00");
    assert.equal(sku?.unit_cost, "1750.00");
    const stockAfter = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM stock_movements");
    assert.equal(stockAfter.rows[0]?.count, stockBefore.rows[0]?.count);
    const audit = await client.query<{ changed_by: string }>(
      `SELECT changed_by::text AS changed_by FROM audit_log WHERE table_name = 'skus' AND row_id = $1::bigint`,
      [created.skuId],
    );
    assert.equal(audit.rows[0]?.changed_by, owner);
  });

  it("adds a colour to an existing SEL- product and rejects a new S##- code", async () => {
    const manager = await userId("example.manager");
    await createSku(
      client,
      { id: manager, canSetCost: false },
      {
        skuCode: "SEL-9011B",
        productName: "EXAMPLE: colour parent",
        notes: "",
        barcode: "",
        sellingPrice: "",
        unitCost: "",
      },
    );
    const colour = await createSku(
      client,
      { id: manager, canSetCost: false },
      {
        skuCode: "SEL-9011B-3",
        productName: "",
        notes: "",
        barcode: "",
        sellingPrice: "2990.00",
        unitCost: "",
      },
    );
    assert.equal(colour.skuCode, "SEL-9011B-3");
    assert.match(colour.warning ?? "", /single-colour SKU and numbered colours/);
    await assert.rejects(
      () =>
        createSku(
          client,
          { id: manager, canSetCost: false },
          {
            skuCode: "S10-9012A",
            productName: "",
            notes: "",
            barcode: "",
            sellingPrice: "",
            unitCost: "",
          },
        ),
      (err: unknown) => err instanceof SkuMasterError && /SEL- prefix/.test(err.message),
    );
  });

  it("lets the owner change cost as a new history row and refuses a manager cost", async () => {
    const owner = await userId("example.owner");
    const manager = await userId("example.manager");
    const created = await createSku(
      client,
      { id: owner, canSetCost: true },
      {
        skuCode: "SEL-9013C",
        productName: "EXAMPLE: cost edit",
        notes: "",
        barcode: "",
        sellingPrice: "2500",
        unitCost: "1000",
      },
    );
    await assert.rejects(
      () =>
        updateSku(
          client,
          { id: manager, canSetCost: false },
          {
            skuId: created.skuId,
            productName: "EXAMPLE: cost edit",
            notes: "manager edit",
            barcode: "",
            sellingPrice: "2500",
            unitCost: "1100",
            status: "active",
          },
        ),
      (err: unknown) => err instanceof SkuMasterError && /Owner/.test(err.message),
    );
    await updateSku(
      client,
      { id: manager, canSetCost: false },
      {
        skuId: created.skuId,
        productName: "EXAMPLE: renamed title",
        notes: "manager edit",
        barcode: "",
        sellingPrice: "2600",
        unitCost: "",
        status: "discontinued",
      },
    );
    const afterManager = await getSkuMaster(client, created.skuId, true);
    assert.equal(afterManager?.sku_code, "SEL-9013C");
    assert.equal(afterManager?.product_name, "EXAMPLE: renamed title");
    assert.equal(afterManager?.selling_price, "2600.00");
    assert.equal(afterManager?.sku_status, "discontinued");
    assert.equal(afterManager?.unit_cost, "1000.00");
  });
});
