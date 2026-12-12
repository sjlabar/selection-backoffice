// Read-only tracking. Adapters do not book, cancel, or write to a courier.

export type NormalizedTrackingEvent = {
  cn: string;
  eventAt: Date;
  courierStatusRaw: string;
  location: string | null;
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
};

export type CourierCode = "leopards" | "postex" | "trax" | "tcs" | "mnp";

export interface CourierTrackingAdapter {
  readonly code: CourierCode;
  readonly batchSize: number;
  trackShipments(
    cns: readonly string[],
    secrets: CourierSecrets,
    ctx: TrackContext,
  ): Promise<TrackShipmentResult[]>;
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
