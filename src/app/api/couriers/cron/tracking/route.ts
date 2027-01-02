import { handleCourierTrackingCron } from "@/lib/courier-cron";
import { getPool } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 110;

// Hostinger cron calls this. It is not a signed-in page. The shared secret is the check.
// GET is accepted because some Hostinger cron jobs can only fetch a URL.
// The handler stops before Hostinger's 120-second Node.js request limit and releases the lock.

async function handle(request: Request): Promise<Response> {
  return handleCourierTrackingCron(request, {
    connect: async () => {
      const client = await getPool().connect();
      await client.query("SET TIME ZONE 'Asia/Karachi'");
      return {
        client,
        release: () => client.release(),
      };
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  return handle(request);
}

export async function POST(request: Request): Promise<Response> {
  return handle(request);
}
