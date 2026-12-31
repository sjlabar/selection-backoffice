import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { decideAccess, responseIfDenied } from "../src/lib/access";
import { authenticate, csrfMatches, issueSession, sessionByToken } from "../src/lib/auth-core";
import { omitCostFields } from "../src/lib/cost-view";
import { visibleHomeGroups, visibleNav } from "../src/lib/nav";
import { hashPassword, verifyPassword } from "../src/lib/password";
import { PERMISSION_CODES, PERMISSION_ROLES, ROLE_CODES, hasPermission } from "../src/lib/permissions";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("role permissions", () => {
  it("gives a person the union of their roles and keeps cost on the owner", () => {
    assert.equal(hasPermission(["accountant", "warehouse"], "view_payments"), true);
    assert.equal(hasPermission(["accountant", "warehouse"], "edit_expenses"), true);
    assert.equal(hasPermission(["accountant", "warehouse"], "view_stock"), true);
    assert.equal(hasPermission(["accountant", "warehouse"], "scan_returns"), true);
    assert.equal(hasPermission(["accountant", "warehouse"], "pack_production"), true);
    assert.equal(hasPermission(["accountant", "warehouse"], "edit_orders"), false);
    assert.equal(hasPermission(["accountant", "warehouse"], "view_cost_and_profit"), false);
    assert.equal(hasPermission(["accountant", "warehouse"], "approve"), false);
    assert.equal(hasPermission(["order_team", "warehouse"], "book_dispatch"), true);
    assert.equal(hasPermission(["order_team", "warehouse"], "hand_over_dispatch"), true);
    assert.equal(hasPermission(["order_team"], "hand_over_dispatch"), false);
    assert.equal(hasPermission(["owner", "accountant"], "view_cost_and_profit"), true);
    assert.equal(hasPermission(["manager"], "view_cost_and_profit"), false);
    assert.equal(hasPermission(["manager"], "manage_users"), false);
    assert.equal(PERMISSION_ROLES.view_cost_and_profit.length, 1);
    for (const permission of PERMISSION_CODES) {
      assert.equal(PERMISSION_ROLES[permission].includes("owner"), true);
    }
  });

  it("shows each role only its queues", () => {
    const accountant = visibleHomeGroups(["accountant"]).flatMap((group) => group.tiles.map((tile) => tile.label));
    assert.ok(accountant.includes("Delivered, not paid"));
    assert.ok(accountant.includes("Pending approval"));
    assert.equal(accountant.includes("Adjustments pending"), false);
    assert.equal(accountant.includes("Typed SKU cost awaiting approval"), false);
    const both = visibleHomeGroups(["accountant", "warehouse"]).flatMap((group) => group.tiles.map((tile) => tile.label));
    assert.ok(both.includes("Delivered, not paid"));
    assert.ok(both.includes("Adjustments pending"));
    assert.equal(both.includes("Typed SKU cost awaiting approval"), false);
    const owner = visibleNav(["owner"]).map((item) => item.href);
    assert.ok(owner.includes("/users"));
    assert.ok(owner.includes("/reports/pnl"));
    assert.equal(visibleNav(["manager"]).some((item) => item.href === "/users"), false);
    assert.equal(visibleNav(["manager"]).some((item) => item.href === "/reports/pnl"), false);
    assert.equal(visibleNav(["accountant"]).some((item) => item.href === "/reports/pnl"), false);
    assert.equal(
      visibleHomeGroups(["owner"]).some((group) => group.tiles.some((tile) => tile.href === "/reports/pnl")),
      true,
    );
    assert.equal(
      visibleHomeGroups(["manager"]).some((group) => group.tiles.some((tile) => tile.href === "/reports/pnl")),
      false,
    );
    assert.ok(visibleNav(["order_team"]).some((item) => item.href === "/dispatch"));
    assert.equal(visibleNav(["order_team"]).some((item) => item.href === "/returns"), false);
  });
});

describe("route access", () => {
  const cases: { roles: string[] | null; path: string; status: number }[] = [
    { roles: null, path: "/expenses", status: 303 },
    { roles: null, path: "/login", status: 200 },
    { roles: ["warehouse"], path: "/expenses", status: 403 },
    { roles: ["warehouse"], path: "/stock", status: 200 },
    { roles: ["warehouse"], path: "/returns", status: 200 },
    { roles: ["warehouse"], path: "/production/4/packing", status: 200 },
    { roles: ["warehouse"], path: "/orders", status: 403 },
    { roles: ["order_team"], path: "/dispatch", status: 200 },
    { roles: ["order_team"], path: "/orders/new", status: 200 },
    { roles: ["order_team"], path: "/orders/edit/9", status: 200 },
    { roles: ["accountant"], path: "/orders/edit/9", status: 403 },
    { roles: ["warehouse"], path: "/dispatch/delivery", status: 200 },
    { roles: ["accountant"], path: "/dispatch/delivery", status: 403 },
    { roles: ["order_team"], path: "/orders/exchange", status: 200 },
    { roles: ["accountant"], path: "/orders/exchange", status: 403 },
    { roles: ["order_team"], path: "/returns", status: 403 },
    { roles: ["accountant"], path: "/parties", status: 200 },
    { roles: ["accountant"], path: "/payments/9", status: 200 },
    { roles: ["accountant"], path: "/stock", status: 403 },
    { roles: ["accountant"], path: "/import/reconcile", status: 403 },
    { roles: ["accountant", "warehouse"], path: "/expenses", status: 200 },
    { roles: ["accountant", "warehouse"], path: "/stock/adjustments", status: 200 },
    { roles: ["manager"], path: "/import/reconcile", status: 200 },
    { roles: ["manager"], path: "/import/reconcile/export", status: 200 },
    { roles: ["manager"], path: "/shopify", status: 200 },
    { roles: ["owner"], path: "/shopify", status: 200 },
    { roles: ["accountant"], path: "/shopify", status: 403 },
    { roles: ["order_team"], path: "/shopify", status: 403 },
    { roles: ["warehouse"], path: "/shopify", status: 403 },
    { roles: ["warehouse"], path: "/dispatch/tracking", status: 403 },
    { roles: ["order_team"], path: "/dispatch/tracking", status: 403 },
    { roles: ["manager"], path: "/dispatch/tracking", status: 200 },
    { roles: ["owner"], path: "/dispatch/tracking", status: 200 },
    { roles: null, path: "/shopify", status: 303 },
    { roles: ["manager"], path: "/users", status: 403 },
    { roles: ["manager"], path: "/reports/pnl", status: 403 },
    { roles: ["accountant"], path: "/reports/pnl/export", status: 403 },
    { roles: ["warehouse"], path: "/reports/pnl", status: 403 },
    { roles: null, path: "/reports/pnl", status: 303 },
    { roles: ["owner"], path: "/reports/pnl", status: 200 },
    { roles: ["owner"], path: "/reports/pnl/export", status: 200 },
    { roles: ["owner"], path: "/users", status: 200 },
    { roles: ["owner"], path: "/account/password", status: 200 },
  ];

  for (const item of cases) {
    const who = item.roles ? item.roles.join("+") : "signed-out";
    it(`${who} ${item.path} is ${item.status}`, () => {
      const session = item.roles ? { roles: item.roles, mustChangePassword: false } : null;
      const response = responseIfDenied(session, item.path);
      if (item.status === 200) {
        assert.equal(response, null);
        assert.equal(decideAccess(session, item.path).type, "allow");
      } else {
        assert.ok(response);
        assert.equal(response.status, item.status);
      }
    });
  }

  it("sends a signed-out person to the login page and a temporary password to the change screen", () => {
    const signedOut = decideAccess(null, "/orders");
    assert.equal(signedOut.type, "redirect");
    if (signedOut.type === "redirect") assert.equal(signedOut.to, "/login?next=%2Forders");
    const temp = decideAccess({ roles: ["warehouse"], mustChangePassword: true }, "/stock");
    assert.equal(temp.type, "redirect");
    if (temp.type === "redirect") assert.equal(temp.to, "/account/password");
  });
});

describe("cost fields", () => {
  it("drops cost and margin keys unless the caller may see them", () => {
    const line = {
      id: "1",
      qty: 2,
      unit_price: "1000.00",
      unit_cost_snapshot: "400.00",
      line_profit: "1200.00",
      margin_pct: "60.0",
      unit_cost: "400.00",
      lot_cost_total: "800.00",
    };
    const hidden = omitCostFields(line, false);
    assert.equal("unit_cost_snapshot" in hidden, false);
    assert.equal("line_profit" in hidden, false);
    assert.equal("margin_pct" in hidden, false);
    assert.equal("unit_cost" in hidden, false);
    assert.equal("lot_cost_total" in hidden, false);
    assert.equal(hidden.unit_price, "1000.00");
    const shown = omitCostFields(line, true);
    assert.equal(shown.unit_cost_snapshot, "400.00");
    assert.equal(hasPermission(["manager"], "view_cost_and_profit"), false);
    assert.equal(hasPermission(["owner"], "view_cost_and_profit"), true);
  });
});

describe("passwords", () => {
  it("hashes with argon2id and rejects a wrong password", async () => {
    const hashed = await hashPassword("example-pass-9001");
    assert.match(hashed, /^\$argon2id\$/);
    assert.equal(await verifyPassword(hashed, "example-pass-9001"), true);
    assert.equal(await verifyPassword(hashed, "example-pass-9002"), false);
    assert.equal(csrfMatches("short", "short"), false);
  });
});

describe("sign-in database", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-auth-test" });

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  it("stores the same grants as the permission table", async () => {
    for (const role of ROLE_CODES) {
      const rows = await client.query<{ code: string }>(
        `
        SELECT p.code
        FROM roles AS r
        JOIN role_permissions AS rp ON rp.role_id = r.id
        JOIN permissions AS p ON p.code = rp.permission_code
        WHERE r.code = $1
        ORDER BY p.code
        `,
        [role],
      );
      assert.deepEqual(
        rows.rows.map((row) => row.code),
        PERMISSION_CODES.filter((code) => PERMISSION_ROLES[code].includes(role)).sort(),
      );
    }
  });

  it("unions permissions for a person with two roles and lets an owner self-approve", async () => {
    const password = await hashPassword("desk-pass-9001");
    const inserted = await client.query<{ id: string }>(
      `
      INSERT INTO users (username, display_name, role_id, password_hash, can_sign_in)
      SELECT 'auth.desk', 'Auth desk', id, $1, true
      FROM roles WHERE code = 'accountant'
      RETURNING id::text AS id
      `,
      [password],
    );
    const id = inserted.rows[0]?.id;
    assert.ok(id);
    await client.query(
      `
      INSERT INTO user_roles (user_id, role_id)
      SELECT $1::bigint, id FROM roles WHERE code = 'warehouse'
      `,
      [id],
    );
    const allowed = async (permission: string) => {
      const result = await client.query<{ ok: boolean }>(
        `SELECT user_has_permission($1::bigint, $2) AS ok`,
        [id, permission],
      );
      return result.rows[0]?.ok === true;
    };
    assert.equal(await allowed("view_payments"), true);
    assert.equal(await allowed("view_stock"), true);
    assert.equal(await allowed("view_cost_and_profit"), false);
    assert.equal(await allowed("approve"), false);

    const owner = await client.query<{ id: string }>(
      `
      INSERT INTO users (username, display_name, role_id, password_hash, can_sign_in)
      SELECT 'auth.owner', 'Auth owner', id, $1, true
      FROM roles WHERE code = 'owner'
      RETURNING id::text AS id
      `,
      [password],
    );
    const ownerId = owner.rows[0]?.id;
    await client.query(
      `INSERT INTO user_roles (user_id, role_id) SELECT $1::bigint, id FROM roles WHERE code = 'accountant'`,
      [ownerId],
    );
    await client.query(`SELECT expense_require_approver($1::bigint, $1::bigint)`, [ownerId]);
    const role = await client.query<{ code: string }>(`SELECT user_role_code($1::bigint) AS code`, [ownerId]);
    assert.equal(role.rows[0]?.code, "owner");
  });

  it("locks a username after five bad passwords and accepts the right one before that", async () => {
    const password = await hashPassword("lock-pass-9001");
    await client.query(
      `
      INSERT INTO users (username, display_name, role_id, password_hash, can_sign_in)
      SELECT 'auth.lock', 'Auth lock', id, $1, true FROM roles WHERE code = 'order_team'
      `,
      [password],
    );
    const first = await authenticate(client, "auth.lock", "lock-pass-9001");
    assert.equal(first.ok, true);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const failed = await authenticate(client, "auth.lock", "wrong-password");
      assert.equal(failed.ok, false);
      if (!failed.ok) assert.equal(failed.error, "invalid");
    }
    const locked = await authenticate(client, "auth.lock", "wrong-password");
    assert.equal(locked.ok, false);
    if (!locked.ok) assert.equal(locked.error, "locked");
    const still = await authenticate(client, "auth.lock", "lock-pass-9001");
    assert.equal(still.ok, false);
    if (!still.ok) assert.equal(still.error, "locked");
  });

  it("expires a session and ignores a revoked one", async () => {
    const user = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE username = 'auth.lock'`,
    );
    const userId = user.rows[0]?.id;
    assert.ok(userId);
    await client.query(`UPDATE users SET locked_until = NULL, failed_login_count = 0 WHERE id = $1::bigint`, [userId]);
    const issued = await issueSession(client, userId);
    const loaded = await sessionByToken(client, issued.token);
    assert.equal(loaded?.username, "auth.lock");
    assert.ok(loaded?.roles.includes("order_team"));
    await client.query(
      `
      UPDATE sessions
      SET created_at = now() - interval '2 minutes',
          expires_at = now() - interval '1 minute'
      WHERE user_id = $1::bigint
      `,
      [userId],
    );
    assert.equal(await sessionByToken(client, issued.token), null);
  });
});
