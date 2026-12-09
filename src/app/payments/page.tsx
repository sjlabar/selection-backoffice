import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Payments" };

export default function PaymentsPage() {
  return (
    <NotBuilt
      title="Courier payments"
      purpose="Remitted means the matched COD line is on an issued statement. Bank matched is a separate mark. The bank amount must equal the statement net exactly. Delivered but not paid is late after 10 days."
      phase="Phase 2"
    />
  );
}
