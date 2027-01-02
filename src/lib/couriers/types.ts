// Tracking, booking, cancel, and loadsheet. A method that the courier does not
// support returns unsupported and does not send HTTP.

export type NormalizedTrackingEvent = {
  cn: string;
  eventAt: Date;
  courierStatusRaw: string;
  location: string | null;
  statusCode?: string | null;
};

export type TrackShipmentResult = {
  cn: string;
  events: NormalizedTrackingEvent[];
  error: string | null;
};

export type CourierSecrets = {
  ref: string;
  values: Readonly<Record<string, string>>;
  secretValues: readonly string[];
};

export type TrackContext = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
  maxAttempts: number;
  backoffMs: number;
  gapMs: number;
  env: NodeJS.ProcessEnv;
  callLabel?: string;
  // Merchant account number. M&P bulk tracking sends this as AccountNo.
  accountNo?: string;
  // Epoch ms. Public M&P tracking stops starting new CN calls after this.
  deadlineAt?: number | null;
};

export type CourierCallLog = {
  method: string;
  httpStatus: number | null;
  requestSummary: string;
  responseSummary: string;
};

export type BookShipmentInput = {
  orderRef: string;
  pieces: number;
  weightGrams: number;
  codAmount: string;
  consigneeName: string;
  consigneePhone: string;
  consigneeAddress: string;
  consigneeCity: string;
  consigneeEmail: string | null;
  remarks: string | null;
  paymentMode: "cod" | "bank_prepaid";
  accountNo: string;
};

export type BookShipmentResult =
  | { ok: true; cn: string; courierBookingRef: string | null; labelUrl: string | null; log: CourierCallLog }
  | { ok: false; error: string; log: CourierCallLog | null };

export type CancelBookingResult =
  | { ok: true; log: CourierCallLog }
  | { ok: false; error: string; log: CourierCallLog | null; unsupported?: boolean };

export type LoadsheetApiResult =
  | { ok: true; challanNo: string | null; slipUrl: string | null; log: CourierCallLog }
  | { ok: false; error: string; log: CourierCallLog | null; unsupported?: boolean };

export type CourierCode = "leopards" | "postex" | "trax" | "tcs" | "mnp";

export interface CourierTrackingAdapter {
  readonly code: CourierCode;
  readonly batchSize: number;
  readonly supportsCancel: boolean;
  readonly supportsLoadsheet: boolean;
  trackShipments(
    cns: readonly string[],
    secrets: CourierSecrets,
    ctx: TrackContext,
  ): Promise<TrackShipmentResult[]>;
  bookShipment(
    input: BookShipmentInput,
    secrets: CourierSecrets,
    ctx: TrackContext,
  ): Promise<BookShipmentResult>;
  cancelBooking(
    cn: string,
    secrets: CourierSecrets,
    ctx: TrackContext,
  ): Promise<CancelBookingResult>;
  generateLoadsheet(
    cns: readonly string[],
    secrets: CourierSecrets,
    ctx: TrackContext,
  ): Promise<LoadsheetApiResult>;
}

export class CourierConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CourierConfigError";
  }
}

export class CourierHttpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CourierHttpError";
  }
}
