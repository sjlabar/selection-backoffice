export { WAREHOUSE_ACTOR_EMAIL as DISPATCH_ACTOR_EMAIL } from "@/lib/actors";

export function formatWaiting(seconds: number | string): string {
  const value = typeof seconds === "number" ? seconds : Number(seconds);
  if (!Number.isFinite(value) || value < 0) return "—";
  const whole = Math.floor(value);
  const days = Math.floor(whole / 86400);
  if (days >= 1) return `${days}d`;
  const hours = Math.floor(whole / 3600);
  if (hours >= 1) return `${hours}h`;
  const minutes = Math.floor(whole / 60);
  return `${minutes}m`;
}

export function shipmentStatusLabel(status: string): string {
  switch (status) {
    case "booked":
      return "Booked";
    case "picked_up":
      return "Picked up";
    case "in_transit":
      return "In transit";
    case "out_for_delivery":
      return "Out for delivery";
    case "delivered":
      return "Delivered";
    case "returned":
      return "Returned";
    case "cancelled":
      return "Cancelled";
    case "lost":
      return "Lost";
    default:
      return status;
  }
}

export function deliveryMethodLabel(method: string): string {
  switch (method) {
    case "courier":
      return "Courier";
    case "hand_delivered":
      return "Hand delivered";
    default:
      return method;
  }
}

const PICKUP_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

// datetime-local, read as Asia/Karachi by the database cast.
export function parsePickupTime(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0) return null;
  const match = PICKUP_TIME.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:00`;
}
