import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Orders" };

export default function OrdersPage() {
  return (
    <NotBuilt
      title="Orders"
      purpose="One list for every channel. Six order statuses: Placed, Confirmed, Dispatched, Delivered, Returned, Cancelled. Remitted is a payment status. Cancel pending is a flag."
      phase="Phase 1 step 2"
    />
  );
}
