import { shopifyStoreHost } from "@/lib/shopify-hmac";
import { mapGraphqlOrder, ShopifyOrderError } from "@/lib/shopify-map";
import { shopifyApplyError, upsertShopifyOrder, type Sql } from "@/lib/shopify-order";

export const SHOPIFY_ADMIN_API_VERSION = "2026-10";
const ORDER_PAGE_CAP = 40;
const LINE_PAGE_CAP = 20;
const KARACHI_OFFSET_MS = 5 * 60 * 60 * 1000;

const LINE_FIELDS = `
  id
  title
  sku
  quantity
  currentQuantity
  originalUnitPriceSet { shopMoney { amount currencyCode } }
  totalDiscountSet { shopMoney { amount currencyCode } }
  variant { id sku }
`;

export const ORDERS_UPDATED_SINCE = `
query OrdersUpdatedSince($cursor: String, $search: String!) {
  orders(first: 50, after: $cursor, query: $search, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      createdAt
      updatedAt
      cancelledAt
      displayFinancialStatus
      displayFulfillmentStatus
      tags
      note
      phone
      currencyCode
      paymentGatewayNames
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      totalPriceSet { shopMoney { amount currencyCode } }
      currentTotalDiscountsSet { shopMoney { amount currencyCode } }
      totalOutstandingSet { shopMoney { amount currencyCode } }
      customer { id displayName firstName lastName phone }
      shippingAddress { name phone city address1 address2 }
      lineItems(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes { ${LINE_FIELDS} }
      }
    }
  }
}
`;

export const ORDER_LINE_ITEMS = `
query OrderLineItems($id: ID!, $cursor: String) {
  order(id: $id) {
    lineItems(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { ${LINE_FIELDS} }
    }
  }
}
`;

const READ_ONLY_OPERATIONS = new Set([
  "OrdersUpdatedSince",
  "OrderLineItems",
  "ProductsCatalog",
  "ProductVariants",
]);

export type ShopifyFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export type ShopifyPollResult = {
  runId: string;
  status: "finished" | "failed";
  ordersRead: number;
  ordersUpserted: number;
  ordersUnchanged: number;
  linesUnmatched: number;
  ordersError: number;
  pagesRead: number;
  errorSummary: string | null;
};

export function assertReadOnlyShopifyDocument(document: string, operationName: string): void {
  if (!READ_ONLY_OPERATIONS.has(operationName)) {
    throw new Error(`Shopify sync refuses operation ${operationName}.`);
  }
  const stripped = document.replace(/#[^\n]*/g, "").trim();
  if (/\b(mutation|subscription)\b/i.test(stripped)) {
    throw new Error("Shopify sync is read-only and refuses mutations.");
  }
  if (!/^query\b/i.test(stripped)) {
    throw new Error("Shopify sync only sends GraphQL queries.");
  }
}

export function shopifyAdminGraphqlUrl(domain: string): string {
  const host = shopifyStoreHost(domain);
  if (!host) throw new Error("SHOPIFY_STORE_DOMAIN must be the store myshopify.com host.");
  return `https://${host}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`;
}

// A date-only value is midnight in Asia/Karachi. Pakistan does not use daylight saving.
export function parseShopifySince(raw: string): Date | null {
  const text = raw.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const utc = new Date(Date.UTC(year, month - 1, day));
    if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return null;
    return new Date(utc.getTime() - KARACHI_OFFSET_MS);
  }
  if (!text) return null;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

export function shopifyOrderSearch(since: Date): string {
  return `updated_at:>='${since.toISOString()}' AND (status:open OR status:closed OR status:cancelled)`;
}

export function parseShopifySyncArgs(argv: string[]): { ok: true; since: Date } | { ok: false; error?: string } {
  const args = argv.filter((arg) => arg !== "--");
  if (args.includes("--help") || args.includes("-h")) return { ok: false };
  let sinceRaw: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg.startsWith("--since=")) {
      sinceRaw = arg.slice("--since=".length);
      continue;
    }
    if (arg === "--since") {
      sinceRaw = args[index + 1] ?? "";
      index += 1;
      continue;
    }
    return { ok: false, error: `Unknown argument ${arg}.` };
  }
  if (!sinceRaw) return { ok: false, error: "Pass --since=YYYY-MM-DD." };
  const since = parseShopifySince(sinceRaw);
  if (!since) return { ok: false, error: `Could not read --since ${sinceRaw}. Use YYYY-MM-DD.` };
  return { ok: true, since };
}

export function shopifySyncUsage(): string {
  return "Usage: pnpm shopify:sync -- --since=YYYY-MM-DD\nReads orders updated since that date. Sends no mutations.";
}

export async function postShopifyGraphql(
  input: {
    storeDomain: string;
    token: string;
    document: string;
    operationName: string;
    variables: Record<string, unknown>;
    fetch: ShopifyFetch;
  },
): Promise<unknown> {
  assertReadOnlyShopifyDocument(input.document, input.operationName);
  if (!input.token.trim() || /[\r\n]/.test(input.token)) {
    throw new Error("SHOPIFY_ADMIN_TOKEN is missing.");
  }
  const response = await input.fetch(shopifyAdminGraphqlUrl(input.storeDomain), {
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
  if (!response.ok) {
    const detail = firstGraphqlMessage(body);
    const hint = response.status === 401 ? " Check SHOPIFY_ADMIN_TOKEN." : "";
    throw new Error(`Shopify Admin API returned HTTP ${response.status}.${hint}${detail ? ` ${detail}` : ""}`);
  }
  const message = firstGraphqlMessage(body);
  if (message) throw new Error(`Shopify Admin API: ${message}`);
  return body;
}

export async function runShopifyOrderPoll(
  client: Sql,
  input: { since: Date; storeDomain: string; token: string; fetch: ShopifyFetch; isolate?: boolean },
): Promise<ShopifyPollResult> {
  const isolate = input.isolate !== false;
  const search = shopifyOrderSearch(input.since);
  shopifyAdminGraphqlUrl(input.storeDomain);
  if (!input.token.trim()) throw new Error("SHOPIFY_ADMIN_TOKEN is missing.");

  if (isolate) await client.query("BEGIN");
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO shopify_sync_runs (kind, since_at, status)
     VALUES ('poll', $1::timestamptz, 'running')
     RETURNING id::text AS id`,
    [input.since.toISOString()],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The sync run was not stored.");
  if (isolate) await client.query("COMMIT");

  let ordersRead = 0;
  let ordersUpserted = 0;
  let ordersUnchanged = 0;
  let linesUnmatched = 0;
  let ordersError = 0;
  let pagesRead = 0;
  let latest: Date | null = null;
  const messages: string[] = [];
  let status: "finished" | "failed" = "finished";
  let cursor: string | null = null;
  let finishedPages = false;

  const applyOne = async (node: Record<string, unknown>): Promise<void> => {
    await fillLineItems(node, input);
    const mapped = mapGraphqlOrder(node);
    const linePage = asRecord(asRecord(node.lineItems)?.pageInfo);
    if (linePage?.hasNextPage === true) {
      messages.push(`${mapped.orderNo}: line items were truncated. Stored lines were not removed.`);
    }
    if (isolate) await client.query("BEGIN");
    else await client.query("SAVEPOINT shopify_apply");
    try {
      const outcome = await upsertShopifyOrder(client, mapped, { detail: "Shopify poll" });
      await client.query(isolate ? "COMMIT" : "RELEASE SAVEPOINT shopify_apply");
      if (outcome.action === "unchanged") ordersUnchanged += 1;
      else ordersUpserted += 1;
      linesUnmatched += outcome.unmatchedLines;
      if (mapped.updatedAt) {
        const updated = new Date(mapped.updatedAt);
        if (!latest || updated > latest) latest = updated;
      }
    } catch (error) {
      await client.query(isolate ? "ROLLBACK" : "ROLLBACK TO SAVEPOINT shopify_apply");
      const applyError = shopifyApplyError(error);
      if (!applyError) throw error;
      ordersError += 1;
      messages.push(`${mapped.orderNo}: ${applyError.message}`);
    }
  };

  try {
    for (let page = 0; page < ORDER_PAGE_CAP; page += 1) {
      const body = await postShopifyGraphql({
        storeDomain: input.storeDomain,
        token: input.token,
        document: ORDERS_UPDATED_SINCE,
        operationName: "OrdersUpdatedSince",
        variables: { cursor, search },
        fetch: input.fetch,
      });
      pagesRead += 1;
      const connection = readConnection(body, "orders");
      for (const node of connection.nodes) {
        ordersRead += 1;
        if (!isRecord(node)) {
          ordersError += 1;
          messages.push("Shopify returned an order that is not an object.");
          continue;
        }
        try {
          await applyOne(node);
        } catch (error) {
          if (error instanceof ShopifyOrderError) {
            ordersError += 1;
            messages.push(error.message);
            continue;
          }
          throw error;
        }
      }
      if (!connection.hasNextPage) {
        finishedPages = true;
        break;
      }
      if (!connection.endCursor) throw new Error("Shopify returned another page without a cursor.");
      cursor = connection.endCursor;
    }
    if (!finishedPages) {
      status = "failed";
      messages.push("Stopped after 40 pages. More orders remain. Run again with a later --since.");
    }
  } catch (error) {
    status = "failed";
    messages.push(error instanceof Error ? error.message.split("\n")[0] : "The Shopify poll failed.");
  }

  const errorSummary = messages.length > 0 ? clip(messages.join(" "), 2000) : null;
  if (isolate) await client.query("BEGIN");
  await client.query(
    `UPDATE shopify_sync_runs SET
       status = $2,
       orders_read = $3,
       orders_upserted = $4,
       orders_unchanged = $5,
       lines_unmatched = $6,
       orders_error = $7,
       pages_read = $8,
       latest_updated_at = $9::timestamptz,
       error_summary = $10,
       finished_at = now()
     WHERE id = $1::bigint`,
    [
      runId,
      status,
      ordersRead,
      ordersUpserted,
      ordersUnchanged,
      linesUnmatched,
      ordersError,
      pagesRead,
      latest ? latest.toISOString() : null,
      errorSummary,
    ],
  );
  if (isolate) await client.query("COMMIT");

  return {
    runId,
    status,
    ordersRead,
    ordersUpserted,
    ordersUnchanged,
    linesUnmatched,
    ordersError,
    pagesRead,
    errorSummary,
  };
}

async function fillLineItems(
  node: Record<string, unknown>,
  input: { storeDomain: string; token: string; fetch: ShopifyFetch },
): Promise<void> {
  const connection = asRecord(node.lineItems);
  if (!connection) return;
  const pageInfo = asRecord(connection.pageInfo);
  if (pageInfo?.hasNextPage !== true) return;
  const orderId = typeof node.id === "string" && /^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(node.id) ? node.id : null;
  if (!orderId) throw new ShopifyOrderError("Shopify order id is missing.");
  const nodes = Array.isArray(connection.nodes) ? [...connection.nodes] : [];
  let cursor = typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null;
  if (!cursor) throw new ShopifyOrderError("Shopify line items have no cursor.");
  for (let page = 0; page < LINE_PAGE_CAP; page += 1) {
    const body = await postShopifyGraphql({
      storeDomain: input.storeDomain,
      token: input.token,
      document: ORDER_LINE_ITEMS,
      operationName: "OrderLineItems",
      variables: { id: orderId, cursor },
      fetch: input.fetch,
    });
    const data = asRecord(asRecord(body)?.data);
    const order = asRecord(data?.order);
    if (!order) throw new ShopifyOrderError("Shopify did not return the rest of the lines.");
    const next = asRecord(order.lineItems);
    const nextNodes = next && Array.isArray(next.nodes) ? next.nodes : [];
    nodes.push(...nextNodes);
    const nextPage = asRecord(next?.pageInfo);
    if (nextPage?.hasNextPage !== true) {
      connection.nodes = nodes;
      connection.pageInfo = { hasNextPage: false, endCursor: null };
      return;
    }
    cursor = typeof nextPage.endCursor === "string" ? nextPage.endCursor : null;
    if (!cursor) throw new ShopifyOrderError("Shopify line items have no cursor.");
  }
  connection.nodes = nodes;
  connection.pageInfo = { hasNextPage: true, endCursor: cursor };
}

function readConnection(body: unknown, field: "orders"): { nodes: unknown[]; hasNextPage: boolean; endCursor: string | null } {
  const data = asRecord(asRecord(body)?.data);
  const connection = asRecord(data?.[field]);
  if (!connection || !Array.isArray(connection.nodes)) {
    throw new Error("Shopify Admin API returned no orders.");
  }
  const pageInfo = asRecord(connection.pageInfo);
  const endCursor = pageInfo && typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null;
  return {
    nodes: connection.nodes,
    hasNextPage: pageInfo?.hasNextPage === true,
    endCursor,
  };
}

function firstGraphqlMessage(body: unknown): string | null {
  const record = asRecord(body);
  const errors = record?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const first = asRecord(errors[0]);
  const message = first?.message;
  if (typeof message !== "string" || message.trim() === "") return "Shopify returned an error.";
  return clip(message.trim(), 300);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return asRecord(value) !== null;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}
