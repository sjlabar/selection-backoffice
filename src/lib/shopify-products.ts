import { parseShopifyId } from "@/lib/shopify-map";
import {
  assertReadOnlyShopifyDocument,
  postShopifyGraphql,
  type ShopifyFetch,
} from "@/lib/shopify-graphql";
import {
  rememberUnmatchedVariant,
  syncShopifyVariant,
  type ShopifyVariantLink,
  type SyncVariantResult,
} from "@/lib/shopify-mapping";
import type { Sql } from "@/lib/shopify-order";

const PRODUCT_PAGE_CAP = 80;
const VARIANT_PAGE_CAP = 20;
export const PRODUCT_PAGE_SIZE = 10;
export const VARIANT_PAGE_SIZE = 20;

const VARIANT_FIELDS = `
  id
  title
  sku
  inventoryItem { id }
`;

export const PRODUCTS_CATALOG = `
query ProductsCatalog($cursor: String) {
  products(first: ${PRODUCT_PAGE_SIZE}, after: $cursor, sortKey: UPDATED_AT, query: "status:active OR status:draft OR status:archived") {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      title
      updatedAt
      variants(first: ${VARIANT_PAGE_SIZE}) {
        pageInfo { hasNextPage endCursor }
        nodes { ${VARIANT_FIELDS} }
      }
    }
  }
}
`;

export const PRODUCT_VARIANTS = `
query ProductVariants($id: ID!, $cursor: String) {
  product(id: $id) {
    variants(first: ${VARIANT_PAGE_SIZE}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { ${VARIANT_FIELDS} }
    }
  }
}
`;

export class ShopifyProductError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyProductError";
  }
}

export type ShopifyProductPollResult = {
  runId: string;
  status: "finished" | "failed";
  productsRead: number;
  variantsRead: number;
  variantsLinked: number;
  variantsUnchanged: number;
  variantsUnmatched: number;
  variantsConflict: number;
  rowsError: number;
  pagesRead: number;
  errorSummary: string | null;
};

export function parseShopifyProductSyncArgs(argv: string[]): { ok: true } | { ok: false; error?: string } {
  const args = argv.filter((arg) => arg !== "--");
  if (args.includes("--help") || args.includes("-h")) return { ok: false };
  const unknown = args.find((arg) => arg.length > 0);
  if (unknown) return { ok: false, error: `Unknown argument ${unknown}.` };
  return { ok: true };
}

export function shopifyProductSyncUsage(): string {
  return "Usage: pnpm shopify:sync-products\nReads products and variants. Sends no mutations and does not create SKUs.";
}

type MappedProduct = {
  shopifyProductId: string;
  title: string | null;
  variants: ShopifyVariantLink[];
  variantsComplete: boolean;
  droppedVariants: number;
};

export function mapGraphqlProduct(node: unknown): MappedProduct {
  const product = asRecord(node);
  if (!product) throw new ShopifyProductError("Shopify product node is missing.");
  const shopifyProductId = parseShopifyId(product.id);
  if (!shopifyProductId) throw new ShopifyProductError("Shopify product id is missing.");
  const connection = asRecord(product.variants);
  const nodes = connection?.nodes;
  if (!Array.isArray(nodes)) throw new ShopifyProductError(`Shopify product ${shopifyProductId} has no variants.`);
  const page = asRecord(connection?.pageInfo);
  const variants: ShopifyVariantLink[] = [];
  let droppedVariants = 0;
  for (const item of nodes) {
    const variant = mapVariantNode(item, shopifyProductId, optionalText(product.title));
    if (variant) variants.push(variant);
    else droppedVariants += 1;
  }
  return {
    shopifyProductId,
    title: optionalText(product.title),
    variants,
    variantsComplete: page?.hasNextPage !== true,
    droppedVariants,
  };
}

export async function runShopifyProductPoll(
  client: Sql,
  input: {
    storeDomain: string;
    token: string;
    fetch: ShopifyFetch;
    isolate?: boolean;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<ShopifyProductPollResult> {
  const isolate = input.isolate !== false;
  assertReadOnlyShopifyDocument(PRODUCTS_CATALOG, "ProductsCatalog");
  assertReadOnlyShopifyDocument(PRODUCT_VARIANTS, "ProductVariants");
  if (!input.token.trim()) throw new Error("Shopify access token is missing.");

  if (isolate) await client.query("BEGIN");
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO shopify_product_sync_runs (status)
     VALUES ('running')
     RETURNING id::text AS id`,
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The product sync run was not stored.");
  if (isolate) await client.query("COMMIT");

  let productsRead = 0;
  let variantsRead = 0;
  let variantsLinked = 0;
  let variantsUnchanged = 0;
  let variantsUnmatched = 0;
  let variantsConflict = 0;
  let rowsError = 0;
  let pagesRead = 0;
  const messages: string[] = [];
  let status: "finished" | "failed" = "finished";
  let cursor: string | null = null;
  let finishedPages = false;

  const applyOne = async (variant: ShopifyVariantLink): Promise<void> => {
    if (isolate) await client.query("BEGIN");
    else await client.query("SAVEPOINT shopify_variant");
    try {
      const outcome: SyncVariantResult = await syncShopifyVariant(client, variant);
      await client.query(isolate ? "COMMIT" : "RELEASE SAVEPOINT shopify_variant");
      if (outcome.outcome === "linked") variantsLinked += 1;
      else if (outcome.outcome === "unchanged") variantsUnchanged += 1;
      else if (outcome.outcome === "unmatched") variantsUnmatched += 1;
      else variantsConflict += 1;
      if (outcome.detail) messages.push(outcome.detail);
    } catch (error) {
      await client.query(isolate ? "ROLLBACK" : "ROLLBACK TO SAVEPOINT shopify_variant");
      rowsError += 1;
      const message = error instanceof Error ? error.message.split("\n")[0] : "The variant could not be stored.";
      messages.push(`Variant ${variant.shopifyVariantId}: ${message}`);
      if (isolate) await client.query("BEGIN");
      else await client.query("SAVEPOINT shopify_variant_review");
      try {
        await rememberUnmatchedVariant(client, variant, clip(message, 500));
        await client.query(isolate ? "COMMIT" : "RELEASE SAVEPOINT shopify_variant_review");
      } catch {
        await client.query(isolate ? "ROLLBACK" : "ROLLBACK TO SAVEPOINT shopify_variant_review");
      }
    }
  };

  try {
    for (let page = 0; page < PRODUCT_PAGE_CAP; page += 1) {
      const body = await postShopifyGraphql({
        storeDomain: input.storeDomain,
        token: input.token,
        document: PRODUCTS_CATALOG,
        operationName: "ProductsCatalog",
        variables: { cursor },
        fetch: input.fetch,
        sleep: input.sleep,
      });
      pagesRead += 1;
      const connection = readProductConnection(body);
      for (const node of connection.nodes) {
        productsRead += 1;
        if (!isRecord(node)) {
          rowsError += 1;
          messages.push("Shopify returned a product that is not an object.");
          continue;
        }
        try {
          await fillVariants(node, input);
          const product = mapGraphqlProduct(node);
          if (!product.variantsComplete) {
            messages.push(`Product ${product.shopifyProductId}: variants were truncated.`);
          }
          if (product.droppedVariants > 0) {
            rowsError += product.droppedVariants;
            messages.push(`Product ${product.shopifyProductId}: ${product.droppedVariants} variants had no id.`);
          }
          for (const variant of product.variants) {
            variantsRead += 1;
            await applyOne(variant);
          }
        } catch (error) {
          if (error instanceof ShopifyProductError) {
            rowsError += 1;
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
      if (!connection.endCursor) throw new Error("Shopify returned another product page without a cursor.");
      cursor = connection.endCursor;
    }
    if (!finishedPages) {
      status = "failed";
      messages.push("Stopped after 80 pages. More products remain. Run the product sync again.");
    }
  } catch (error) {
    status = "failed";
    messages.push(error instanceof Error ? error.message.split("\n")[0] : "The Shopify product poll failed.");
  }

  const errorSummary = messages.length > 0 ? clip(messages.join(" "), 2000) : null;
  if (isolate) await client.query("BEGIN");
  await client.query(
    `UPDATE shopify_product_sync_runs SET
       status = $2,
       products_read = $3,
       variants_read = $4,
       variants_linked = $5,
       variants_unchanged = $6,
       variants_unmatched = $7,
       variants_conflict = $8,
       rows_error = $9,
       pages_read = $10,
       error_summary = $11,
       finished_at = now()
     WHERE id = $1::bigint`,
    [
      runId,
      status,
      productsRead,
      variantsRead,
      variantsLinked,
      variantsUnchanged,
      variantsUnmatched,
      variantsConflict,
      rowsError,
      pagesRead,
      errorSummary,
    ],
  );
  if (isolate) await client.query("COMMIT");

  return {
    runId,
    status,
    productsRead,
    variantsRead,
    variantsLinked,
    variantsUnchanged,
    variantsUnmatched,
    variantsConflict,
    rowsError,
    pagesRead,
    errorSummary,
  };
}

function mapVariantNode(
  value: unknown,
  shopifyProductId: string,
  productTitle: string | null,
): ShopifyVariantLink | null {
  const variant = asRecord(value);
  if (!variant) return null;
  const shopifyVariantId = parseShopifyId(variant.id);
  if (!shopifyVariantId) return null;
  const inventory = asRecord(variant.inventoryItem);
  return {
    shopifyProductId,
    shopifyVariantId,
    shopifyInventoryItemId: inventory ? parseShopifyId(inventory.id) : null,
    productTitle,
    variantTitle: optionalText(variant.title),
    skuText: optionalText(variant.sku),
  };
}

async function fillVariants(
  node: Record<string, unknown>,
  input: { storeDomain: string; token: string; fetch: ShopifyFetch; sleep?: (ms: number) => Promise<void> },
): Promise<void> {
  const connection = asRecord(node.variants);
  if (!connection) return;
  const pageInfo = asRecord(connection.pageInfo);
  if (pageInfo?.hasNextPage !== true) return;
  const productId = typeof node.id === "string" && /^gid:\/\/shopify\/Product\/[1-9][0-9]*$/.test(node.id) ? node.id : null;
  if (!productId) throw new ShopifyProductError("Shopify product id is missing.");
  const nodes = Array.isArray(connection.nodes) ? [...connection.nodes] : [];
  let cursor = typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null;
  if (!cursor) throw new ShopifyProductError("Shopify variants have no cursor.");
  for (let page = 0; page < VARIANT_PAGE_CAP; page += 1) {
    const body = await postShopifyGraphql({
      storeDomain: input.storeDomain,
      token: input.token,
      document: PRODUCT_VARIANTS,
      operationName: "ProductVariants",
      variables: { id: productId, cursor },
      fetch: input.fetch,
      sleep: input.sleep,
    });
    const data = asRecord(asRecord(body)?.data);
    const product = asRecord(data?.product);
    if (!product) throw new ShopifyProductError("Shopify did not return the rest of the variants.");
    const next = asRecord(product.variants);
    const nextNodes = next && Array.isArray(next.nodes) ? next.nodes : [];
    nodes.push(...nextNodes);
    const nextPage = asRecord(next?.pageInfo);
    if (nextPage?.hasNextPage !== true) {
      connection.nodes = nodes;
      connection.pageInfo = { hasNextPage: false, endCursor: null };
      return;
    }
    cursor = typeof nextPage.endCursor === "string" ? nextPage.endCursor : null;
    if (!cursor) throw new ShopifyProductError("Shopify variants have no cursor.");
  }
  connection.nodes = nodes;
  connection.pageInfo = { hasNextPage: true, endCursor: cursor };
}

function readProductConnection(body: unknown): { nodes: unknown[]; hasNextPage: boolean; endCursor: string | null } {
  const data = asRecord(asRecord(body)?.data);
  const connection = asRecord(data?.products);
  if (!connection || !Array.isArray(connection.nodes)) {
    throw new Error("Shopify Admin API returned no products.");
  }
  const pageInfo = asRecord(connection.pageInfo);
  const endCursor = pageInfo && typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null;
  return {
    nodes: connection.nodes,
    hasNextPage: pageInfo?.hasNextPage === true,
    endCursor,
  };
}

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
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
