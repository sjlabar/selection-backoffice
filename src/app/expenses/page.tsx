import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Expenses" };

export default function ExpensesPage() {
  return (
    <NotBuilt
      title="Expenses"
      purpose="Every expense needs approval: draft or submitted, then approved, then voided. Approvals are for the Owner and the Manager. Personal spending from a business account is Misc."
      phase="Phase 2"
    />
  );
}
