import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Parties" };

export default function PartiesPage() {
  return (
    <NotBuilt
      title="Parties"
      purpose="Wholesale parties stay in their own table, separate from retail customers. Credit limit is a warning only. Default payment terms are 15 days."
      phase="Phase 3"
    />
  );
}
