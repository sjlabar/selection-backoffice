import type { QueryResultRow } from "pg";
import { parseShopifyId } from "@/lib/shopify-map";
import { shopifyAdminGraphqlUrl } from "@/lib/shopify-graphql";

const BATCH_SIZE = 25;
const MAX_BATCHES = 40;
const READ_BATCH = 50;
const MAX_THROTTLE_TRIES = 3;
const STALE_SEND_MINUTES = 15;

export const INVENTORY_SET_QUANTITIES = `
mutation InventorySetQuantities($input: InventorySetQuantitiesInput!) {
  inventorySetQuantities(input: $input) {
    inventoryAdjustmentGroup {
      reason
      changes {
        name
        delta
        quantityAfterChange
      }
    }
    userErrors {
      field
      message
      code
    }
  }
}
`;

export const INVENTORY_AVAILABLE = `
query InventoryAvailable($ids: [ID!]!, $locationId: ID!) {
  nodes(ids: $ids) {
    id
    ... on InventoryItem {
      inventoryLevel(locationId: $locationId) {
        quantities(names: ["available"]) {
          name
          quantity
        }
      }
    }
  }
}
`;

const ALLOWED_DOCUMENTS = new Map<string, string>([
  ["InventorySetQuantities", INVENTORY_SET_QUANTITIES],
  ["InventoryAvailable", INVENTORY_AVAILABLE],
]);

export type Sql = {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};

export type ShopifyInventoryFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json: () => Promise<unknown>;
}>;

export type StockPushMode = "dry_run" | "apply";

export type StockPushLine = {
  skuId: string;
  skuCode: string;
  inventoryItemId: string | null;
  locationId: string | null;
  qty: number | null;
  action: "would_send" | "sent" | "skipped" | "failed" | "retry";
  detail: string | null;
};

export type StockPushResult = {
  mode: StockPushMode;
  syncEnabled: boolean;
  locationId: string | null;
  lines: StockPushLine[];
  wouldSend: number;
  sent: number;
  skipped: number;
  failed: number;
  retried: number;
  reconcileRan: boolean;
  throttled: boolean;
  errorSummary: string | null;
};

export type StockPushInput = {
  mode: StockPushMode;
  reconcile?: boolean;
  storeDomain: string;
  token: string;
  locationId: string;
  fetch: ShopifyInventoryFetch;
  isolate?: boolean;
  skipExampleSkus?: boolean;
  skuIds?: readonly string[];
  sleep?: (ms: number) => Promise<void>;
};

type EligibleSku = {
  sku_id: string;
  sku_code: string;
  inventory_item_id: string;
  notes: string | null;
  qty_push: number;
};

type ClaimedRow = {
  id: string;
  sku_id: string;
  attempts: number;
  trigger: string;
  not_before: Date;
};

type ReadyRow = {
  id: string;
  skuId: string;
  skuCode: string;
  inventoryItemId: string;
  qty: number;
  attempts: number;
  notBefore: Date;
  trigger: string;
};

type CallResult =
  | { ok: true; body: unknown }
  | { ok: false; kind: "throttled"; retryAfterSeconds: number; message: string }
  | { ok: false; kind: "error"; message: string };

export class ShopifyStockPushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyStockPushError";
  }
}

export function parseShopifyLocationId(raw: string): string | null {
  return parseShopifyId(raw);
}

export function shopifyInventoryGid(kind: "InventoryItem" | "Location", id: string): string {
  return `gid://shopify/${kind}/${id}`;
}

export function stockPushBackoffSeconds(attempts: number): number {
  const step = Math.min(Math.max(Math.trunc(attempts), 1), 8);
  return Math.min(60 * 2 ** (step - 1), 3600);
}

export function stockPushThrottleSeconds(status: number, retryAfter: string | null, body: unknown): number | null {
  const throttled = status === 429 || graphqlThrottle(body);
  if (!throttled) return null;
  const header = retryAfterSeconds(retryAfter);
  if (header !== null) return clampSeconds(header);
  const cost = throttleCostSeconds(body);
  if (cost !== null) return clampSeconds(cost);
  return 2;
}

export function parseShopifyStockPushArgs(
  argv: string[],
): { ok: true; mode: StockPushMode; reconcile: boolean } | { ok: false; error?: string } {
  const args = argv.filter((arg) => arg !== "--");
  if (args.includes("--help") || args.includes("-h")) return { ok: false };
  let apply = false;
  let dryRun = false;
  let reconcile = false;
  for (const arg of args) {
    if (arg === "--apply") {
      apply = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--reconcile") {
      reconcile = true;
      continue;
    }
    return { ok: false, error: `Unknown argument ${arg}.` };
  }
  if (apply && dryRun) return { ok: false, error: "Pass either --apply or --dry-run." };
  return { ok: true, mode: apply ? "apply" : "dry_run", reconcile };
}

export function shopifyStockPushUsage(): string {
  return [
    "Usage: pnpm shopify:push-stock [--apply] [--reconcile]",
    "Dry run is the default. It logs the available quantity and does not call Shopify.",
    "--apply sets that quantity at SHOPIFY_LOCATION_ID when the global switch is on.",
    "--reconcile compares Shopify. A dry run still does not call Shopify.",
  ].join("\n");
}

export function formatStockPushLine(line: StockPushLine): string {
  const item = line.inventoryItemId ?? "none";
  const location = line.locationId ?? "unset";
  const qty = line.qty === null ? "—" : String(line.qty);
  const detail = line.detail ? `  ${line.detail}` : "";
  return `${line.skuCode}  item ${item}  location ${location}  qty ${qty}  ${line.action}${detail}`;
}

export function formatStockPushSummary(result: StockPushResult): string {
  const mode = result.mode === "dry_run" ? "dry run" : "apply";
  const switchText = result.syncEnabled ? "switch on" : "switch off";
  const location = result.locationId ? `location ${result.locationId}` : "location unset";
  return `${mode}  ${switchText}  ${location}  would send ${result.wouldSend}  sent ${result.sent}  skipped ${result.skipped}  failed ${result.failed}  retry ${result.retried}`;
}

export function assertShopifyInventoryDocument(document: string, operationName: string): void {
  const allowed = ALLOWED_DOCUMENTS.get(operationName);
  if (!allowed || normalizeGraphql(allowed) !== normalizeGraphql(document)) {
    throw new Error(`Shopify stock push refuses operation ${operationName}.`);
  }
}

export async function setShopifyStockSyncEnabled(
  client: Sql,
  input: { enabled: boolean; actorId: string },
): Promise<void> {
  const value = input.enabled ? "true" : "false";
  await client.query(
    `UPDATE app_settings
     SET value = $1, updated_by = $2::bigint
     WHERE key = 'shopify_inventory_sync_enabled'`,
    [value, input.actorId],
  );
}

export async function postShopifyInventory(input: {
  storeDomain: string;
  token: string;
  document: string;
  operationName: string;
  variables: Record<string, unknown>;
  fetch: ShopifyInventoryFetch;
}): Promise<CallResult> {
  assertShopifyInventoryDocument(input.document, input.operationName);
  if (!input.token.trim() || /[\r\n]/.test(input.token)) {
    return { ok: false, kind: "error", message: "SHOPIFY_ADMIN_TOKEN is missing." };
  }
  let url: string;
  try {
    url = shopifyAdminGraphqlUrl(input.storeDomain);
  } catch (error) {
    const message = error instanceof Error ? error.message : "SHOPIFY_STORE_DOMAIN is not a myshopify.com host.";
    return { ok: false, kind: "error", message };
  }
  const response = await input.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": input.token,
    },
    body: JSON.stringify({
      query: input.document,
      operationName: input.operationName,
      variables: input.variables,
    }),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const retryAfter = response.headers?.get("retry-after") ?? null;
  const throttle = stockPushThrottleSeconds(response.status, retryAfter, body);
  if (throttle !== null) {
    return { ok: false, kind: "throttled", retryAfterSeconds: throttle, message: "Shopify rate limit. Will retry." };
  }
  if (!response.ok) {
    const detail = firstGraphqlMessage(body);
    const hint = response.status === 401 ? " Check SHOPIFY_ADMIN_TOKEN." : "";
    return {
      ok: false,
      kind: "error",
      message: clip(`Shopify Admin API returned HTTP ${response.status}.${hint}${detail ? ` ${detail}` : ""}`, 500),
    };
  }
  const message = firstGraphqlMessage(body);
  if (message) return { ok: false, kind: "error", message: clip(`Shopify Admin API: ${message}`, 500) };
  return { ok: true, body };
}

export async function runShopifyStockPush(client: Sql, input: StockPushInput): Promise<StockPushResult> {
  const isolate = input.isolate !== false;
  const skipExample = input.skipExampleSkus !== false;
  const sleep = input.sleep ?? delay;
  const locationId = parseShopifyLocationId(input.locationId);
  const syncEnabled = (await setting(client, "shopify_inventory_sync_enabled")) === "true";
  const lines: StockPushLine[] = [];
  const base = {
    mode: input.mode,
    syncEnabled,
    locationId,
    lines,
    wouldSend: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    retried: 0,
    reconcileRan: false,
    throttled: false,
    errorSummary: null as string | null,
  };

  const tx = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (isolate) {
      await client.query("BEGIN");
      try {
        const result = await fn();
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    await client.query("SAVEPOINT shopify_stock");
    try {
      const result = await fn();
      await client.query("RELEASE SAVEPOINT shopify_stock");
      return result;
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT shopify_stock");
      await client.query("RELEASE SAVEPOINT shopify_stock");
      throw error;
    }
  };

  if (input.mode === "dry_run") {
    const eligible = await listEligible(client, input.skuIds);
    for (const row of eligible) {
      if (skipExample && isExampleNote(row.notes)) {
        lines.push(lineFrom(row, locationId, "skipped", "Example SKU. Not sent to Shopify."));
        base.skipped += 1;
        continue;
      }
      const detail = syncEnabled ? null : "The global switch is off.";
      lines.push(lineFrom(row, locationId, "would_send", detail));
      base.wouldSend += 1;
    }
    return base;
  }

  if (!syncEnabled) {
    base.errorSummary = "Shopify stock push is off. Turn it on after opening stock is signed off.";
    return base;
  }
  if (!locationId) {
    base.errorSummary = "Set SHOPIFY_LOCATION_ID to the Shopify location that is the warehouse.";
    return base;
  }
  if (!input.token.trim() || /[\r\n]/.test(input.token)) {
    base.errorSummary = "SHOPIFY_ADMIN_TOKEN is missing.";
    return base;
  }
  if (!input.storeDomain.trim()) {
    base.errorSummary = "Set SHOPIFY_STORE_DOMAIN to the store myshopify.com host.";
    return base;
  }
  try {
    shopifyAdminGraphqlUrl(input.storeDomain);
  } catch (error) {
    base.errorSummary = error instanceof Error ? error.message : "SHOPIFY_STORE_DOMAIN is not a myshopify.com host.";
    return base;
  }

  await tx(() => releaseStaleSends(client));

  const reconcileDue = input.reconcile === true || (await reconcileIsDue(client));
  if (reconcileDue) {
    const reconciled = await reconcileAvailable(client, input, locationId, skipExample, sleep, tx);
    if (reconciled.throttled) {
      base.throttled = true;
      base.retried += reconciled.retried;
      base.errorSummary = "Shopify rate limit during reconcile. Run the push again.";
      return base;
    }
    if (reconciled.error) {
      base.errorSummary = reconciled.error;
      return base;
    }
    base.reconcileRan = true;
  }

  const maxAttempts = await maxAttemptSetting(client);
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const claimed = await tx(() => claimDue(client, input.skuIds));
    if (claimed.length === 0) break;
    const ready: ReadyRow[] = [];
    for (const row of claimed) {
      const prepared = await prepareClaim(client, row, skipExample);
      if (prepared.kind === "skip") {
        await tx(() => markSkipped(client, row.id, prepared.reason, prepared.qty));
        lines.push({
          skuId: row.sku_id,
          skuCode: prepared.skuCode,
          inventoryItemId: prepared.inventoryItemId,
          locationId,
          qty: prepared.qty,
          action: "skipped",
          detail: prepared.reason,
        });
        base.skipped += 1;
        continue;
      }
      ready.push(prepared.row);
    }
    if (ready.length === 0) continue;

    const sent = await sendReady(client, input, locationId, ready, maxAttempts, sleep, tx, lines, base);
    if (sent === "stop") break;
  }

  const more = await dueRemain(client, input.skuIds);
  if (more) {
    base.errorSummary = "More SKUs are still due. Run the push again.";
  }
  return base;
}

async function sendReady(
  client: Sql,
  input: StockPushInput,
  locationId: string,
  ready: ReadyRow[],
  maxAttempts: number,
  sleep: (ms: number) => Promise<void>,
  tx: <T>(fn: () => Promise<T>) => Promise<T>,
  lines: StockPushLine[],
  base: StockPushResult,
): Promise<"continue" | "stop"> {
  for (let attempt = 0; attempt < MAX_THROTTLE_TRIES; attempt += 1) {
    const call = await postSet(input, locationId, ready);
    if (call.ok === false && call.kind === "throttled") {
      if (attempt < MAX_THROTTLE_TRIES - 1) {
        base.retried += ready.length;
        await sleep(call.retryAfterSeconds * 1000);
        continue;
      }
      await tx(() => releaseThrottle(client, ready.map((row) => row.id), call.retryAfterSeconds));
      for (const row of ready) {
        lines.push(readyLine(row, locationId, "retry", call.message));
      }
      base.retried += ready.length;
      base.throttled = true;
      base.errorSummary = "Shopify rate limit. The queue will try again.";
      return "stop";
    }
    if (call.ok === false) {
      await recordFailure(client, tx, ready, maxAttempts, call.message, locationId, lines, base);
      return "continue";
    }
    const parsed = readSetResult(call.body);
    if (!parsed.ok && ready.length > 1) {
      for (const row of ready) {
        const one = await sendOne(client, input, locationId, row, maxAttempts, sleep, tx, lines, base);
        if (one === "stop") return "stop";
      }
      return "continue";
    }
    if (!parsed.ok) {
      await recordFailure(client, tx, ready, maxAttempts, parsed.message, locationId, lines, base);
      return "continue";
    }
    const mismatch = ready.length === 1 && parsed.quantityAfter !== null && parsed.quantityAfter !== ready[0]?.qty;
    if (mismatch && ready[0]) {
      await recordFailure(
        client,
        tx,
        ready,
        maxAttempts,
        `Shopify available is ${parsed.quantityAfter} after the set.`,
        locationId,
        lines,
        base,
      );
      return "continue";
    }
    await tx(async () => {
      for (const row of ready) await markSent(client, row, locationId);
    });
    for (const row of ready) {
      lines.push(readyLine(row, locationId, "sent", null));
      base.sent += 1;
    }
    return "continue";
  }
  return "continue";
}

async function sendOne(
  client: Sql,
  input: StockPushInput,
  locationId: string,
  row: ReadyRow,
  maxAttempts: number,
  sleep: (ms: number) => Promise<void>,
  tx: <T>(fn: () => Promise<T>) => Promise<T>,
  lines: StockPushLine[],
  base: StockPushResult,
): Promise<"continue" | "stop"> {
  for (let attempt = 0; attempt < MAX_THROTTLE_TRIES; attempt += 1) {
    const call = await postSet(input, locationId, [row]);
    if (call.ok === false && call.kind === "throttled") {
      if (attempt < MAX_THROTTLE_TRIES - 1) {
        base.retried += 1;
        await sleep(call.retryAfterSeconds * 1000);
        continue;
      }
      await tx(() => releaseThrottle(client, [row.id], call.retryAfterSeconds));
      lines.push(readyLine(row, locationId, "retry", call.message));
      base.retried += 1;
      base.throttled = true;
      base.errorSummary = "Shopify rate limit. The queue will try again.";
      return "stop";
    }
    if (call.ok === false) {
      await recordFailure(client, tx, [row], maxAttempts, call.message, locationId, lines, base);
      return "continue";
    }
    const parsed = readSetResult(call.body);
    if (!parsed.ok) {
      await recordFailure(client, tx, [row], maxAttempts, parsed.message, locationId, lines, base);
      return "continue";
    }
    if (parsed.quantityAfter !== null && parsed.quantityAfter !== row.qty) {
      await recordFailure(
        client,
        tx,
        [row],
        maxAttempts,
        `Shopify available is ${parsed.quantityAfter} after the set.`,
        locationId,
        lines,
        base,
      );
      return "continue";
    }
    await tx(() => markSent(client, row, locationId));
    lines.push(readyLine(row, locationId, "sent", null));
    base.sent += 1;
    return "continue";
  }
  return "continue";
}

async function recordFailure(
  client: Sql,
  tx: <T>(fn: () => Promise<T>) => Promise<T>,
  rows: ReadyRow[],
  maxAttempts: number,
  message: string,
  locationId: string,
  lines: StockPushLine[],
  base: StockPushResult,
): Promise<void> {
  const clipped = clip(message, 500);
  await tx(async () => {
    for (const row of rows) await markFailed(client, row, maxAttempts, clipped);
  });
  for (const row of rows) {
    const failed = row.attempts >= maxAttempts;
    lines.push(readyLine(row, locationId, failed ? "failed" : "retry", clipped));
    if (failed) base.failed += 1;
    else base.retried += 1;
  }
}

function postSet(input: StockPushInput, locationId: string, rows: ReadyRow[]): Promise<CallResult> {
  return postShopifyInventory({
    storeDomain: input.storeDomain,
    token: input.token,
    document: INVENTORY_SET_QUANTITIES,
    operationName: "InventorySetQuantities",
    variables: {
      input: {
        name: "available",
        reason: "correction",
        quantities: rows.map((row) => ({
          inventoryItemId: shopifyInventoryGid("InventoryItem", row.inventoryItemId),
          locationId: shopifyInventoryGid("Location", locationId),
          quantity: row.qty,
          changeFromQuantity: null,
        })),
      },
    },
    fetch: input.fetch,
  });
}

async function reconcileAvailable(
  client: Sql,
  input: StockPushInput,
  locationId: string,
  skipExample: boolean,
  sleep: (ms: number) => Promise<void>,
  tx: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<{ throttled: boolean; retried: number; error: string | null }> {
  const eligible = (await listEligible(client, input.skuIds)).filter((row) => !skipExample || !isExampleNote(row.notes));
  const locationGid = shopifyInventoryGid("Location", locationId);
  const readings = new Map<string, number | null>();
  let retried = 0;
  for (let index = 0; index < eligible.length; index += READ_BATCH) {
    const slice = eligible.slice(index, index + READ_BATCH);
    let read: CallResult | null = null;
    for (let attempt = 0; attempt < MAX_THROTTLE_TRIES; attempt += 1) {
      read = await postShopifyInventory({
        storeDomain: input.storeDomain,
        token: input.token,
        document: INVENTORY_AVAILABLE,
        operationName: "InventoryAvailable",
        variables: {
          ids: slice.map((row) => shopifyInventoryGid("InventoryItem", row.inventory_item_id)),
          locationId: locationGid,
        },
        fetch: input.fetch,
      });
      if (read.ok || read.kind !== "throttled" || attempt === MAX_THROTTLE_TRIES - 1) break;
      retried += 1;
      await sleep(read.retryAfterSeconds * 1000);
    }
    if (!read) return { throttled: false, retried, error: "Shopify did not return inventory." };
    if (!read.ok && read.kind === "throttled") return { throttled: true, retried, error: null };
    if (!read.ok) return { throttled: false, retried, error: read.message };
    const parsed = readAvailable(read.body);
    if (!parsed.ok) return { throttled: false, retried, error: parsed.message };
    for (const [id, qty] of parsed.values) readings.set(id, qty);
  }

  const differed: { skuId: string; before: number | null }[] = [];
  for (const row of eligible) {
    if (!readings.has(row.inventory_item_id)) continue;
    const before = readings.get(row.inventory_item_id) ?? null;
    if (before === row.qty_push) continue;
    differed.push({ skuId: row.sku_id, before });
  }
  await tx(async () => {
    for (const row of differed) {
      await client.query(`SELECT queue_shopify_inventory_sync($1::bigint, 'reconcile', NULL)`, [row.skuId]);
      await client.query(
        `UPDATE shopify_inventory_sync
         SET not_before = now(), qty_shopify_before = $2::int
         WHERE sku_id = $1::bigint AND status = 'pending'`,
        [row.skuId, row.before],
      );
    }
    await client.query(
      `UPDATE app_settings
       SET value = $1
       WHERE key = 'shopify_inventory_last_reconcile_at'`,
      [new Date().toISOString()],
    );
  });
  return { throttled: false, retried, error: null };
}

async function listEligible(client: Sql, skuIds: readonly string[] | undefined): Promise<EligibleSku[]> {
  const result = await client.query<EligibleSku>(
    `SELECT
       s.id::text AS sku_id,
       s.sku_code,
       s.shopify_inventory_item_id::text AS inventory_item_id,
       s.notes,
       GREATEST(sc.qty_available, 0)::int AS qty_push
     FROM skus AS s
     JOIN stock_current AS sc ON sc.sku_id = s.id
     WHERE s.shopify_stock_sync_enabled
       AND s.shopify_inventory_item_id IS NOT NULL
       AND ($1::bigint[] IS NULL OR s.id = ANY($1::bigint[]))
     ORDER BY s.sku_code`,
    [idFilter(skuIds)],
  );
  return result.rows.flatMap((row) => {
    const qty = asQty(row.qty_push);
    const item = parseShopifyId(row.inventory_item_id);
    if (qty === null || !item) return [];
    return [{ ...row, inventory_item_id: item, qty_push: qty }];
  });
}

async function claimDue(client: Sql, skuIds: readonly string[] | undefined): Promise<ClaimedRow[]> {
  const result = await client.query<ClaimedRow>(
    `UPDATE shopify_inventory_sync AS q
     SET status = 'sending',
         attempts = q.attempts + 1,
         claimed_at = now()
     WHERE q.id IN (
       SELECT id
       FROM shopify_inventory_sync
       WHERE status = 'pending'
         AND not_before <= now()
         AND ($2::bigint[] IS NULL OR sku_id = ANY($2::bigint[]))
       ORDER BY not_before, id
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING
       q.id::text AS id,
       q.sku_id::text AS sku_id,
       q.attempts,
       q.trigger::text AS trigger,
       q.not_before`,
    [BATCH_SIZE, idFilter(skuIds)],
  );
  return result.rows;
}

async function prepareClaim(
  client: Sql,
  row: ClaimedRow,
  skipExample: boolean,
): Promise<
  | { kind: "ready"; row: ReadyRow }
  | { kind: "skip"; reason: string; skuCode: string; inventoryItemId: string | null; qty: number | null }
> {
  const found = await client.query<{
    sku_code: string;
    inventory_item_id: string | null;
    sku_sync: boolean;
    notes: string | null;
    qty_push: number | null;
  }>(
    `SELECT
       s.sku_code,
       s.shopify_inventory_item_id::text AS inventory_item_id,
       s.shopify_stock_sync_enabled AS sku_sync,
       s.notes,
       GREATEST(sc.qty_available, 0)::int AS qty_push
     FROM skus AS s
     JOIN stock_current AS sc ON sc.sku_id = s.id
     WHERE s.id = $1::bigint`,
    [row.sku_id],
  );
  const sku = found.rows[0];
  if (!sku) return { kind: "skip", reason: "SKU is missing.", skuCode: row.sku_id, inventoryItemId: null, qty: null };
  const qty = asQty(sku.qty_push);
  const item = sku.inventory_item_id ? parseShopifyId(sku.inventory_item_id) : null;
  if (skipExample && isExampleNote(sku.notes)) {
    return { kind: "skip", reason: "Example SKU. Not sent to Shopify.", skuCode: sku.sku_code, inventoryItemId: item, qty };
  }
  if (!sku.sku_sync) {
    return { kind: "skip", reason: "Stock push is off for this SKU.", skuCode: sku.sku_code, inventoryItemId: item, qty };
  }
  if (!item || qty === null) {
    return {
      kind: "skip",
      reason: "This SKU has no Shopify inventory item.",
      skuCode: sku.sku_code,
      inventoryItemId: null,
      qty,
    };
  }
  return {
    kind: "ready",
    row: {
      id: row.id,
      skuId: row.sku_id,
      skuCode: sku.sku_code,
      inventoryItemId: item,
      qty,
      attempts: Number(row.attempts),
      notBefore: asDate(row.not_before) ?? new Date(),
      trigger: row.trigger,
    },
  };
}

async function markSkipped(client: Sql, id: string, reason: string, qty: number | null): Promise<void> {
  await client.query(
    `UPDATE shopify_inventory_sync
     SET status = 'skipped',
         last_error = $2,
         qty_software_available = $3::int,
         sent_at = now(),
         claimed_at = NULL
     WHERE id = $1::bigint AND status = 'sending'`,
    [id, clip(reason, 500), qty],
  );
}

async function markSent(client: Sql, row: ReadyRow, locationId: string): Promise<void> {
  const updated = await client.query<{ not_before: Date; trigger: string }>(
    `UPDATE shopify_inventory_sync
     SET status = 'sent',
         shopify_inventory_item_id = $2::bigint,
         shopify_location_id = $3::bigint,
         qty_software_available = $4::int,
         qty_sent = $4::int,
         sent_at = now(),
         last_error = NULL,
         claimed_at = NULL
     WHERE id = $1::bigint AND status = 'sending'
     RETURNING not_before, trigger::text AS trigger`,
    [row.id, row.inventoryItemId, locationId, row.qty],
  );
  const after = updated.rows[0];
  const afterAt = asDate(after?.not_before);
  const notBeforeMoved = afterAt ? afterAt.getTime() > row.notBefore.getTime() : false;
  const triggerMoved = after ? after.trigger !== row.trigger : false;
  if (notBeforeMoved || triggerMoved) {
    await client.query(`SELECT queue_shopify_inventory_sync($1::bigint, 'movement', NULL)`, [row.skuId]);
  }
}

async function markFailed(client: Sql, row: ReadyRow, maxAttempts: number, message: string): Promise<void> {
  const delaySeconds = stockPushBackoffSeconds(row.attempts);
  await client.query(
    `UPDATE shopify_inventory_sync
     SET status = CASE WHEN attempts >= $2::int THEN 'failed'::shopify_sync_status ELSE 'pending'::shopify_sync_status END,
         last_error = $3,
         not_before = CASE
           WHEN attempts >= $2::int THEN not_before
           ELSE now() + ($4::int * interval '1 second')
         END,
         claimed_at = NULL
     WHERE id = $1::bigint AND status = 'sending'`,
    [row.id, maxAttempts, message, delaySeconds],
  );
}

async function releaseThrottle(client: Sql, ids: string[], retryAfterSeconds: number): Promise<void> {
  if (ids.length === 0) return;
  await client.query(
    `UPDATE shopify_inventory_sync
     SET status = 'pending',
         attempts = GREATEST(attempts - 1, 0),
         last_error = 'Shopify rate limit. Will retry.',
         not_before = now() + ($2::int * interval '1 second'),
         claimed_at = NULL
     WHERE id = ANY($1::bigint[]) AND status = 'sending'`,
    [ids, retryAfterSeconds],
  );
}

async function releaseStaleSends(client: Sql): Promise<void> {
  await client.query(
    `UPDATE shopify_inventory_sync
     SET status = 'pending',
         attempts = GREATEST(attempts - 1, 0),
         last_error = 'The previous send did not finish. It will be tried again.',
         not_before = now(),
         claimed_at = NULL
     WHERE status = 'sending'
       AND (claimed_at IS NULL OR claimed_at < now() - ($1::int * interval '1 minute'))`,
    [STALE_SEND_MINUTES],
  );
}

async function dueRemain(client: Sql, skuIds: readonly string[] | undefined): Promise<boolean> {
  const result = await client.query(
    `SELECT 1
     FROM shopify_inventory_sync
     WHERE status = 'pending'
       AND not_before <= now()
       AND ($1::bigint[] IS NULL OR sku_id = ANY($1::bigint[]))
     LIMIT 1`,
    [idFilter(skuIds)],
  );
  return (result.rowCount ?? 0) > 0;
}

async function reconcileIsDue(client: Sql): Promise<boolean> {
  const raw = await setting(client, "shopify_inventory_last_reconcile_at");
  if (!raw.trim()) return true;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) return true;
  const minutes = positiveInt(await setting(client, "shopify_sync_reconcile_minutes"), 60, 7 * 24 * 60);
  return Date.now() - at.getTime() >= minutes * 60 * 1000;
}

async function maxAttemptSetting(client: Sql): Promise<number> {
  return positiveInt(await setting(client, "shopify_sync_max_attempts"), 5, 20);
}

async function setting(client: Sql, key: string): Promise<string> {
  const result = await client.query<{ value: string }>(`SELECT value FROM app_settings WHERE key = $1`, [key]);
  return result.rows[0]?.value ?? "";
}

function readSetResult(body: unknown): { ok: true; quantityAfter: number | null } | { ok: false; message: string } {
  const data = asRecord(asRecord(body)?.data);
  const payload = asRecord(data?.inventorySetQuantities);
  if (!payload) return { ok: false, message: "Shopify returned no inventory result." };
  const errors = Array.isArray(payload.userErrors) ? payload.userErrors : [];
  if (errors.length > 0) {
    const messages = errors.map((error) => userErrorMessage(error)).filter((message) => message.length > 0);
    return { ok: false, message: clip(messages.join(" ") || "Shopify rejected the stock push.", 500) };
  }
  const group = asRecord(payload.inventoryAdjustmentGroup);
  const changes = Array.isArray(group?.changes) ? group.changes : [];
  if (changes.length === 1) {
    const qty = asRecord(changes[0])?.quantityAfterChange;
    if (typeof qty === "number" && Number.isInteger(qty) && qty >= 0) return { ok: true, quantityAfter: qty };
  }
  return { ok: true, quantityAfter: null };
}

function readAvailable(body: unknown): { ok: true; values: Map<string, number | null> } | { ok: false; message: string } {
  const data = asRecord(asRecord(body)?.data);
  const nodes = data?.nodes;
  if (!Array.isArray(nodes)) return { ok: false, message: "Shopify returned no inventory levels." };
  const values = new Map<string, number | null>();
  for (const node of nodes) {
    const record = asRecord(node);
    if (!record) continue;
    const id = parseShopifyId(record.id);
    if (!id) continue;
    const level = asRecord(record.inventoryLevel);
    if (!level) {
      values.set(id, null);
      continue;
    }
    const quantities = Array.isArray(level.quantities) ? level.quantities : [];
    const available = quantities
      .map((entry) => asRecord(entry))
      .find((entry) => entry?.name === "available");
    const qty = available?.quantity;
    if (typeof qty === "number" && Number.isInteger(qty)) values.set(id, qty);
    else values.set(id, null);
  }
  return { ok: true, values };
}

function lineFrom(row: EligibleSku, locationId: string | null, action: StockPushLine["action"], detail: string | null): StockPushLine {
  return {
    skuId: row.sku_id,
    skuCode: row.sku_code,
    inventoryItemId: row.inventory_item_id,
    locationId,
    qty: row.qty_push,
    action,
    detail,
  };
}

function readyLine(row: ReadyRow, locationId: string, action: StockPushLine["action"], detail: string | null): StockPushLine {
  return {
    skuId: row.skuId,
    skuCode: row.skuCode,
    inventoryItemId: row.inventoryItemId,
    locationId,
    qty: row.qty,
    action,
    detail,
  };
}

function userErrorMessage(error: unknown): string {
  const record = asRecord(error);
  const message = record?.message;
  if (typeof message !== "string" || message.trim() === "") return "";
  const code = typeof record?.code === "string" ? record.code : "";
  return code ? `${code}: ${message.trim()}` : message.trim();
}

function firstGraphqlMessage(body: unknown): string | null {
  const errors = asRecord(body)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const message = asRecord(errors[0])?.message;
  if (typeof message !== "string" || message.trim() === "") return "Shopify returned an error.";
  return clip(message.trim(), 300);
}

function graphqlThrottle(body: unknown): boolean {
  const errors = asRecord(body)?.errors;
  if (!Array.isArray(errors)) return false;
  return errors.some((error) => {
    const record = asRecord(error);
    const code = asRecord(record?.extensions)?.code;
    const message = typeof record?.message === "string" ? record.message : "";
    return code === "THROTTLED" || message.toLowerCase() === "throttled";
  });
}

function throttleCostSeconds(body: unknown): number | null {
  const cost = asRecord(asRecord(asRecord(body)?.extensions)?.cost);
  const status = asRecord(cost?.throttleStatus);
  const requested = asNumber(cost?.requestedQueryCost);
  const available = asNumber(status?.currentlyAvailable);
  const restore = asNumber(status?.restoreRate);
  if (requested === null || available === null || restore === null || restore <= 0) return null;
  if (requested <= available) return 1;
  return Math.ceil((requested - available) / restore);
}

function retryAfterSeconds(raw: string | null): number | null {
  if (!raw) return null;
  const text = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const seconds = Number(text);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds;
}

function clampSeconds(seconds: number): number {
  return Math.min(Math.max(Math.ceil(seconds), 1), 60);
}

function positiveInt(raw: string, fallback: number, max: number): number {
  if (!/^[0-9]+$/.test(raw.trim())) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

function idFilter(skuIds: readonly string[] | undefined): string[] | null {
  if (skuIds === undefined) return null;
  return [...skuIds];
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

function asQty(value: unknown): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < 0) return null;
  return number;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isExampleNote(notes: string | null): boolean {
  return notes !== null && notes.startsWith("EXAMPLE:");
}

function normalizeGraphql(document: string): string {
  return document.replace(/#[^\n]*/g, "").replace(/\s+/g, " ").trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
