import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  applyStatementPreview,
  parseStatementUploadFields,
  previewStatementUpload,
  STATEMENT_UPLOAD_MAX_BYTES,
  StatementUploadError,
} from "../src/lib/statement-upload";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("statement upload fields", () => {
  it("requires courier, account, and statement ref", () => {
    assert.throws(() => parseStatementUploadFields({ courier: "mnp" }), StatementUploadError);
    const parsed = parseStatementUploadFields({
      courier: "sonic",
      account: "002272",
      statement_ref: "EX-UP-1",
    });
    assert.equal(parsed.courier, "trax");
    assert.equal(parsed.fileKind, "statement_detail");
  });
});

describe("statement upload preview", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-statement-upload-test" });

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

  async function accountantId(): Promise<string> {
    const rows = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE username = 'example.accountant'");
    const id = rows.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  it("stores the uploaded bytes, dry-runs, and applies exactly that preview", async () => {
    const actorId = await accountantId();
    const source = await readFile(path.join(process.cwd(), "examples/courier-mp.example.csv"));
    const bytes = Buffer.concat([source, Buffer.from("\n")]);
    const preview = await previewStatementUpload(client, {
      actorId,
      fileName: "EXAMPLE-upload-mp.csv",
      bytes,
      fields: {
        courier: "mnp",
        account: "18A675",
        statement_ref: "EX-UPLOAD-9001",
      },
      manageTransaction: false,
    });
    const stored = await client.query<{ file_sha256: string; error_summary: string | null; created_by: string }>(
      `SELECT file_sha256, error_summary, created_by::text AS created_by
       FROM settlement_upload_previews WHERE token = $1`,
      [preview.token],
    );
    assert.equal(stored.rows[0]?.error_summary, null);
    assert.equal(stored.rows[0]?.created_by, actorId);

    const applied = await applyStatementPreview(client, {
      token: preview.token,
      actorId,
      manageTransaction: false,
    });
    assert.equal(applied.alreadyApplied, false);
    const statement = await client.query<{ created_by: string; statement_ref: string }>(
      `SELECT created_by::text AS created_by, statement_ref FROM courier_settlements WHERE id = $1::bigint`,
      [applied.settlementId],
    );
    assert.equal(statement.rows[0]?.statement_ref, "EX-UPLOAD-9001");
    assert.equal(statement.rows[0]?.created_by, actorId);

    const again = await applyStatementPreview(client, {
      token: preview.token,
      actorId,
      manageTransaction: false,
    });
    assert.equal(again.alreadyApplied, true);
    assert.equal(again.settlementId, applied.settlementId);
  });

  it("rejects a file over 8 MB", async () => {
    const actorId = await accountantId();
    await assert.rejects(
      () =>
        previewStatementUpload(client, {
          actorId,
          fileName: "EXAMPLE-upload-big.csv",
          bytes: Buffer.alloc(STATEMENT_UPLOAD_MAX_BYTES + 1, 65),
          fields: { courier: "mnp", account: "18A675", statement_ref: "EX-UPLOAD-BIG" },
          manageTransaction: false,
        }),
      (err: unknown) => err instanceof StatementUploadError && /8 MB/.test(err.message),
    );
  });
});
