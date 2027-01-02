import { normalizeCn } from "@/lib/cn";
import {
  COURIER_CRON_DEADLINE_MS,
  isCourierTrackingBusy,
  runLiveCourierTracking,
  type SqlClient,
  type SyncSummary,
} from "@/lib/courier-sync";

export const COURIER_CRON_SECRET_HEADER = "x-courier-cron-secret";

export type CourierCronConnect = () => Promise<{
  client: SqlClient;
  release: () => void;
}>;

export function courierCronSecretMatches(provided: string | null, expected: string | undefined): boolean {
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

export function readCourierCronSecret(request: Request): string | null {
  const header = request.headers.get(COURIER_CRON_SECRET_HEADER) ?? request.headers.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  if (header && !header.toLowerCase().startsWith("bearer ")) return header.trim();
  const url = new URL(request.url);
  return url.searchParams.get("secret");
}

function queryList(url: URL, names: readonly string[]): string[] {
  const values: string[] = [];
  for (const name of names) {
    for (const raw of url.searchParams.getAll(name)) {
      for (const part of raw.split(",")) {
        const cn = normalizeCn(part);
        if (cn) values.push(cn);
      }
    }
  }
  return [...new Set(values)];
}

function publicSummary(result: SyncSummary): Record<string, unknown> {
  return {
    ok: result.status === "finished",
    runId: result.runId,
    status: result.status,
    shipmentsConsidered: result.shipmentsConsidered,
    eventsInserted: result.eventsInserted,
    eventsDuplicate: result.eventsDuplicate,
    unknownStatuses: result.unknownStatuses,
    httpCalls: result.httpCalls,
    accountsSkipped: result.accountsSkipped,
    errorSummary: result.errorSummary,
  };
}

export async function handleCourierTrackingCron(
  request: Request,
  deps: {
    env?: NodeJS.Dict<string>;
    fetch?: typeof fetch;
    connect: CourierCronConnect;
    deadlineMs?: number;
    isolate?: boolean;
  },
): Promise<Response> {
  const env = deps.env ?? process.env;
  const expected = env.COURIER_CRON_SECRET;
  if (!expected?.trim()) {
    return Response.json({ ok: false, error: "COURIER_CRON_SECRET is not set." }, { status: 503 });
  }
  if (!courierCronSecretMatches(readCourierCronSecret(request), expected)) {
    return new Response("Unauthorized\n", { status: 401 });
  }

  const url = new URL(request.url);
  const account = url.searchParams.get("account")?.trim() || undefined;
  const cns = queryList(url, ["cn", "cns"]);

  const connected = await deps.connect();
  try {
    if (account) {
      const found = await connected.client.query(
        `
        SELECT 1
        FROM courier_accounts
        WHERE is_active
          AND api_enabled
          AND (id::text = $1 OR account_no = $1)
        LIMIT 1
        `,
        [account],
      );
      if ((found.rowCount ?? 0) === 0) {
        return Response.json(
          { ok: false, error: "That courier account is not an active tracking account." },
          { status: 400 },
        );
      }
    }

    const result = await runLiveCourierTracking(connected.client, {
      fetch: deps.fetch ?? globalThis.fetch,
      trigger: "cron",
      isolate: deps.isolate !== false,
      env: env as NodeJS.ProcessEnv,
      deadlineMs: deps.deadlineMs ?? COURIER_CRON_DEADLINE_MS,
      account,
      cns: cns.length > 0 ? cns : undefined,
    });
    if (isCourierTrackingBusy(result)) {
      return Response.json({ ok: false, busy: true, error: result.reason }, { status: 409 });
    }
    return Response.json(publicSummary(result));
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : "The courier tracking sync failed.";
    return Response.json({ ok: false, error: message }, { status: 500 });
  } finally {
    connected.release();
  }
}
