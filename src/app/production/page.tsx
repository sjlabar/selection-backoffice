import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Production" };

export default function ProductionPage() {
  return (
    <NotBuilt
      title="Production"
      purpose="Stock from a lot goes in per packed batch. SKU cost is typed per SKU and approved by the owner. The lot cost total is a check, not a block."
      phase="Phase 3"
    />
  );
}
