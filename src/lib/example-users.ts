// Synthetic staff for tests and the local demo. Not real people.
// The password is not a credential. pnpm db:purge-example removes these rows.
export const EXAMPLE_USER_PASSWORD = "example-pass-9001";

export const EXAMPLE_STAFF = [
  { username: "example.owner", displayName: "Example owner", phone: null, roles: ["owner"] },
  { username: "example.manager", displayName: "Example manager", phone: null, roles: ["manager"] },
  { username: "example.accountant", displayName: "Example accountant", phone: "03000000901", roles: ["accountant"] },
  { username: "example.warehouse", displayName: "Example warehouse", phone: null, roles: ["warehouse"] },
  { username: "example.orders", displayName: "Example order team", phone: null, roles: ["order_team"] },
  {
    username: "example.desk",
    displayName: "Example accountant and warehouse",
    phone: "03000000902",
    roles: ["accountant", "warehouse"],
  },
] as const;
