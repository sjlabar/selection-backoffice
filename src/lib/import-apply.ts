import { errorText, type SqlClient } from "@/lib/import-run";

export const APPLY_FAILED = "apply_failed";

let savepointSeq = 0;

function nextSavepoint(prefix: string): string {
  savepointSeq += 1;
  return `${prefix}_${savepointSeq}`;
}

export async function withImportSavepoint<T>(client: SqlClient, prefix: string, work: () => Promise<T>): Promise<T> {
  const name = nextSavepoint(prefix);
  await client.query(`SAVEPOINT ${name}`);
  try {
    const result = await work();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    await client.query(`RELEASE SAVEPOINT ${name}`);
    throw error;
  }
}

export async function tryImportSavepoint(
  client: SqlClient,
  prefix: string,
  work: () => Promise<void>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const name = nextSavepoint(prefix);
  await client.query(`SAVEPOINT ${name}`);
  try {
    await work();
    await client.query("SET CONSTRAINTS orders_status_matches_history IMMEDIATE");
    await client.query("SET CONSTRAINTS orders_status_matches_history DEFERRED");
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return { ok: true };
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    await client.query(`RELEASE SAVEPOINT ${name}`);
    await client.query("SET CONSTRAINTS orders_status_matches_history DEFERRED");
    return { ok: false, error: errorText(error) };
  }
}

export function applyFailedDetail(sheetRow: number, sourceKey: string, error: string): string {
  return `Sheet row ${sheetRow} (${sourceKey}) failed to apply: ${error}. The stored row was left as it is.`;
}
