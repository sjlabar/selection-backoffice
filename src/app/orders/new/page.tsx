import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "New order" };

export default function NewOrderPage() {
  return (
    <NotBuilt
      title="New manual order"
      purpose="WhatsApp, Instagram, Facebook, or reseller orders. The SKU is picked (product, then colour), never typed. New SKU codes are created only in the product master, and only with the SEL- prefix."
      phase="a later Phase 1 step"
    />
  );
}
