const pktDateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Karachi",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function formatPktDateTime(value: Date): string {
  return pktDateTime.format(value);
}

export function isExampleText(value: string | null): boolean {
  return value !== null && value.startsWith("EXAMPLE:");
}
