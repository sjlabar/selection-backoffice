import {
  extraShopifyScopes,
  missingShopifyReadScopes,
  SHOPIFY_READ_SCOPES,
} from "@/lib/shopify-auth";
import {
  assertReadOnlyShopifyDocument,
  postShopifyGraphql,
  type ShopifyFetch,
} from "@/lib/shopify-graphql";

// Read-only store check. It asks for granted scopes and whether one recent
// order returned customer name, phone, and address. The report never includes
// those personal values, and this query does not write orders.

export const SHOP_CONNECTION_CHECK = `
query ShopConnectionCheck {
  currentAppInstallation {
    accessScopes { handle }
  }
  shop { myshopifyDomain }
  orders(first: 1, sortKey: CREATED_AT, reverse: true) {
    nodes {
      id
      customer { displayName defaultPhoneNumber { phoneNumber } }
      shippingAddress { name phone city address1 }
    }
  }
}
`;

export type ShopifyConnectionReport = {
  ok: boolean;
  storeDomain: string | null;
  grantedScopes: string[];
  missingScopes: string[];
  extraScopes: string[];
  neededScopes: readonly string[];
  customerNameReturned: boolean;
  customerPhoneReturned: boolean;
  shippingNameReturned: boolean;
  shippingPhoneReturned: boolean;
  shippingAddressReturned: boolean;
  orderSampleSeen: boolean;
  error: string | null;
};

export async function checkShopifyConnection(input: {
  storeDomain: string;
  token: string;
  fetch: ShopifyFetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ShopifyConnectionReport> {
  assertReadOnlyShopifyDocument(SHOP_CONNECTION_CHECK, "ShopConnectionCheck");
  const empty: ShopifyConnectionReport = {
    ok: false,
    storeDomain: null,
    grantedScopes: [],
    missingScopes: [...SHOPIFY_READ_SCOPES],
    extraScopes: [],
    neededScopes: SHOPIFY_READ_SCOPES,
    customerNameReturned: false,
    customerPhoneReturned: false,
    shippingNameReturned: false,
    shippingPhoneReturned: false,
    shippingAddressReturned: false,
    orderSampleSeen: false,
    error: null,
  };
  try {
    const body = await postShopifyGraphql({
      storeDomain: input.storeDomain,
      token: input.token,
      document: SHOP_CONNECTION_CHECK,
      operationName: "ShopConnectionCheck",
      variables: {},
      fetch: input.fetch,
      sleep: input.sleep,
    });
    const data = asRecord(asRecord(body)?.data);
    const installation = asRecord(data?.currentAppInstallation);
    const scopesRaw = Array.isArray(installation?.accessScopes) ? installation.accessScopes : [];
    const grantedScopes = scopesRaw
      .map((row) => {
        const handle = asRecord(row)?.handle;
        return typeof handle === "string" ? handle.trim() : "";
      })
      .filter((handle) => handle !== "");
    const shop = asRecord(data?.shop);
    const storeDomain = typeof shop?.myshopifyDomain === "string" ? shop.myshopifyDomain : null;
    const orders = asRecord(data?.orders);
    const nodes = Array.isArray(orders?.nodes) ? orders.nodes : [];
    const sample = asRecord(nodes[0]);
    const customer = asRecord(sample?.customer);
    const shipping = asRecord(sample?.shippingAddress);
    const phone = asRecord(customer?.defaultPhoneNumber);
    const missingScopes = missingShopifyReadScopes(grantedScopes);
    const extraScopes = extraShopifyScopes(grantedScopes);
    return {
      ok: missingScopes.length === 0,
      storeDomain,
      grantedScopes,
      missingScopes,
      extraScopes,
      neededScopes: SHOPIFY_READ_SCOPES,
      customerNameReturned: present(customer?.displayName),
      customerPhoneReturned: present(phone?.phoneNumber),
      shippingNameReturned: present(shipping?.name),
      shippingPhoneReturned: present(shipping?.phone),
      shippingAddressReturned: present(shipping?.address1) || present(shipping?.city),
      orderSampleSeen: sample !== null,
      error: null,
    };
  } catch (error) {
    return {
      ...empty,
      error: error instanceof Error ? error.message.split("\n")[0] : "The Shopify connection check failed.",
    };
  }
}

export function formatShopifyConnectionReport(report: ShopifyConnectionReport): string {
  if (report.error) return report.error;
  const parts = [
    report.grantedScopes.length > 0
      ? `Granted scopes: ${report.grantedScopes.join(", ")}.`
      : "Shopify returned no scopes.",
  ];
  if (report.missingScopes.length > 0) {
    parts.push(`Missing: ${report.missingScopes.join(", ")}.`);
  } else {
    parts.push("The four read scopes are present.");
  }
  if (report.extraScopes.length > 0) {
    parts.push(`Also granted: ${report.extraScopes.join(", ")}.`);
  }
  if (!report.orderSampleSeen) {
    parts.push("No order was returned, so customer name, phone, and address could not be checked.");
  } else {
    parts.push(
      `Customer name ${yesNo(report.customerNameReturned)}, customer phone ${yesNo(report.customerPhoneReturned)}, shipping name ${yesNo(report.shippingNameReturned)}, shipping phone ${yesNo(report.shippingPhoneReturned)}, shipping address ${yesNo(report.shippingAddressReturned)}.`,
    );
  }
  return parts.join(" ");
}

function yesNo(value: boolean): string {
  return value ? "returned" : "did not return";
}

function present(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
