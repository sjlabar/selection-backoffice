import Link from "next/link";
import { randomUUID } from "node:crypto";
import { saveManualOrder } from "@/app/orders/manual-actions";
import { ManualOrderForm } from "@/app/orders/manual-order-form";
import { safeDbError } from "@/lib/db";
import { findCustomerByPhone, listPickerSkus, type PickerSku } from "@/lib/order-desk";
import { normalizeOrderPhone } from "@/lib/order-desk-format";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "New order" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function NewOrderPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);
  const phoneRaw = one(params.phone);
  const phone = normalizeOrderPhone(phoneRaw);

  let skus: PickerSku[] = [];
  let loadError: string | null = null;
  let customerHint: string | null = null;
  let name = "";
  let city = "";
  let address = "";

  try {
    skus = await listPickerSkus();
    if (phone) {
      const customer = await findCustomerByPhone(phone);
      if (customer) {
        customerHint = `Existing customer ${customer.phone_norm}. Name, city, and address are filled from the last saved details.`;
        name = customer.name ?? "";
        city = customer.city ?? "";
        address = customer.address ?? "";
      } else {
        customerHint = "No customer with this phone yet. Saving will create one.";
      }
    }
  } catch (err) {
    loadError = safeDbError(err);
  }

  const session = await getSession().catch(() => null);

  return (
    <div className="stack">
      <p>
        <Link className="back-link" href="/orders">
          Orders
        </Link>
      </p>
      <header>
        <p className="eyebrow">Orders</p>
        <h1>New manual order</h1>
        <p className="lede">
          WhatsApp, Instagram, Facebook, reseller, and manual orders. Look up the customer by phone.
          Pick the SKU from the list. Save as Placed, or Save and Confirm so Dispatch can book it.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}

      <section className="panel">
        <form className="filters" method="get" action="/orders/new">
          <label className="search">
            Find customer by phone
            <input type="search" name="phone" defaultValue={phoneRaw} placeholder="03XXXXXXXXX" autoComplete="off" />
          </label>
          <div className="actions">
            <button type="submit">Look up</button>
          </div>
        </form>
      </section>

      {session ? (
        <ManualOrderForm
          action={saveManualOrder}
          csrfToken={session.csrfToken}
          submitKey={randomUUID()}
          skus={skus}
          customerHint={customerHint}
          mode="create"
          defaults={{
            channel: "whatsapp",
            phone: phone ?? phoneRaw,
            name,
            city,
            address,
            paymentMode: "cod",
            advance: "0",
            discount: "0",
            notes: "",
            externalRef: "",
            lines: [],
          }}
        />
      ) : null}
    </div>
  );
}
