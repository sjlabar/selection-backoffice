import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Stock" };

export default function StockPage() {
  return (
    <NotBuilt
      title="Stock"
      purpose="Stock on hand is the sum of movements, not a column on the SKU. Outgoing stock that would go below zero is blocked unless a manager or the owner overrides it with a reason. The Shopify stock push stays off until opening stock is clean."
      phase="Phase 1 step 4"
    />
  );
}
