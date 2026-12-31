import { getShopifyAccessToken, type ShopifyAuthFetch } from "@/lib/shopify-auth";
import {
  clampShopifySince,
  parseShopifySince,
  runShopifyOrderPoll,
  type ShopifyFetch,
  type ShopifyPollResult,
} from "@/lib/shopify-graphql";
import { runShopifyProductPoll, type ShopifyProductPollResult } from "@/lib/shopify-products";
import type { Sql } from "@/lib/shopify-order";

export const SHOPIFY_ORDER_LOCK_KEY = 861234030;
export const SHOPIFY_PRODUCT_LOCK_KEY = 861234031;
const STALE_RUN_MINUTES = 20;
const DEFAULT_OVERLAP_MINUTES = 30;
const CRON_ORDER_PAGE_CAP = 12;

export type ShopifyLiveSkip = {
  skipped: true;
  reason: string;
};

export type ShopifyLiveBusy = {
  busy: true;
  reason: string;
};

export type ShopifyOrderLiveResult = ShopifyPollResult | ShopifyLiveSkip | ShopifyLiveBusy;
export type ShopifyProductLiveResult = ShopifyProductPollResult | ShopifyLiveBusy;

export function isShopifyLiveSkip(result: ShopifyOrderLiveResult): result is ShopifyLiveSkip {
  return "skipped" in result && result.skipped === true;
}

export function isShopifyLiveBusy(result: object): result is ShopifyLiveBusy {
  return "busy" in result && (result as ShopifyLiveBusy).busy === true;
}

export async function readShopifyCutover(client: Sql): Promise<Date | null> {
  const raw = await setting(client, "shopify_order_cutover_at");
  if (!raw.trim()) return null;
  return parseShopifySince(raw);
}

export async function setShopifyCutover(
  client: Sql,
  input: { value: string; actorId: string },
): Promise<Date> {
  const parsed = parseShopifySince(input.value);
  if (!parsed) throw new Error("Cutover start must be a date or timestamp.");
  await client.query(
    `UPDATE app_settings
     SET value = $1, updated_by = $2::bigint
     WHERE key = 'shopify_order_cutover_at'`,
    [parsed.toISOString(), input.actorId],
  );
  await client.query(
    `INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
     VALUES ('app_settings', 0, 'update', jsonb_build_object('shopify_order_cutover_at', $2::text), 'shopify order cutover set', $1::bigint)`,
    [input.actorId, parsed.toISOString()],
  );
  return parsed;
}

export async function incrementalShopifySince(client: Sql, cutover: Date): Promise<Date> {
  const overlapMinutes = positiveInt(await setting(client, "shopify_order_poll_overlap_minutes"), DEFAULT_OVERLAP_MINUTES, 24 * 60);
  const last = await client.query<{ latest_updated_at: Date | null; finished_at: Date | null }>(
    `SELECT latest_updated_at, finished_at
     FROM shopify_sync_runs
     WHERE status = 'finished'
       AND coalesce(error_summary, '') NOT LIKE 'EXAMPLE:%'
     ORDER BY finished_at DESC NULLS LAST, id DESC
     LIMIT 1`,
  );
  const row = last.rows[0];
  const anchor = row?.latest_updated_at ?? row?.finished_at ?? cutover;
  const overlapped = new Date(anchor.getTime() - overlapMinutes * 60 * 1000);
  return clampShopifySince(overlapped, cutover);
}

export async function runLiveShopifyOrderPoll(
  client: Sql,
  input: {
    trigger: "manual" | "cron" | "cli";
    storeDomain: string;
    fetch: ShopifyFetch & ShopifyAuthFetch;
    since?: Date;
    isolate?: boolean;
    sleep?: (ms: number) => Promise<void>;
    requireCutover?: boolean;
  },
): Promise<ShopifyOrderLiveResult> {
  const requireCutover = input.requireCutover !== false;
  const cutover = await readShopifyCutover(client);
  if (requireCutover && !cutover) {
    return {
      skipped: true,
      reason: "Set the Shopify order cutover start on /shopify after the history import. Automatic polling does nothing until then.",
    };
  }
  const locked = await tryLock(client, SHOPIFY_ORDER_LOCK_KEY);
  if (!locked) {
    return { busy: true, reason: "A Shopify order poll is already running." };
  }
  try {
    await failStaleRuns(client, "shopify_sync_runs");
    const access = await getShopifyAccessToken({
      storeDomain: input.storeDomain,
      fetch: input.fetch,
    });
    const since =
      input.since ??
      (cutover ? await incrementalShopifySince(client, cutover) : new Date(0));
    return await runShopifyOrderPoll(client, {
      since,
      storeDomain: input.storeDomain,
      token: access.token,
      fetch: input.fetch,
      isolate: input.isolate,
      cutover,
      pageCap: input.trigger === "cron" ? CRON_ORDER_PAGE_CAP : undefined,
      sleep: input.sleep,
    });
  } finally {
    await unlock(client, SHOPIFY_ORDER_LOCK_KEY);
  }
}

export async function runLiveShopifyProductPoll(
  client: Sql,
  input: {
    storeDomain: string;
    fetch: ShopifyFetch & ShopifyAuthFetch;
    isolate?: boolean;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<ShopifyProductLiveResult> {
  const locked = await tryLock(client, SHOPIFY_PRODUCT_LOCK_KEY);
  if (!locked) {
    return { busy: true, reason: "A Shopify product poll is already running." };
  }
  try {
    await failStaleRuns(client, "shopify_product_sync_runs");
    const access = await getShopifyAccessToken({
      storeDomain: input.storeDomain,
      fetch: input.fetch,
    });
    return await runShopifyProductPoll(client, {
      storeDomain: input.storeDomain,
      token: access.token,
      fetch: input.fetch,
      isolate: input.isolate,
      sleep: input.sleep,
    });
  } finally {
    await unlock(client, SHOPIFY_PRODUCT_LOCK_KEY);
  }
}

export function shopifyCronSecretMatches(provided: string | null, expected: string | undefined): boolean {
  const secret = expected?.trim() ?? "";
  const got = provided?.trim() ?? "";
  if (!secret || !got) return false;
  if (secret.length !== got.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i += 1) {
    diff |= secret.charCodeAt(i) ^ got.charCodeAt(i);
  }
  return diff === 0;
}

export function readShopifyCronSecret(request: Request): string | null {
  const header = request.headers.get("x-shopify-cron-secret") ?? request.headers.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  if (header && !header.toLowerCase().startsWith("bearer ")) return header.trim();
  const url = new URL(request.url);
  return url.searchParams.get("secret");
}

async function tryLock(client: Sql, key: number): Promise<boolean> {
  const result = await client.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock($1) AS locked`, [key]);
  return result.rows[0]?.locked === true;
}

async function unlock(client: Sql, key: number): Promise<void> {
  await client.query(`SELECT pg_advisory_unlock($1)`, [key]);
}

async function failStaleRuns(client: Sql, table: "shopify_sync_runs" | "shopify_product_sync_runs"): Promise<void> {
  await client.query(
    `UPDATE ${table}
     SET status = 'failed',
         error_summary = 'The previous run did not finish.',
         finished_at = now()
     WHERE status = 'running'
       AND started_at < now() - ($1::int * interval '1 minute')`,
    [STALE_RUN_MINUTES],
  );
}

async function setting(client: Sql, key: string): Promise<string> {
  const result = await client.query<{ value: string }>(`SELECT value FROM app_settings WHERE key = $1`, [key]);
  return result.rows[0]?.value ?? "";
}

function positiveInt(raw: string, fallback: number, max: number): number {
  if (!/^[1-9][0-9]*$/.test(raw.trim())) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > max) return fallback;
  return value;
}
