import { NextRequest, NextResponse } from "next/server";
import { rest } from "@/lib/personal/db";
import { runBot } from "@/lib/investing/bot";

// One step of the /investing paper bot. Triggered by Supabase pg_cron with the
// x-internal-secret header, like api/personal/job-scan.

export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const secret = req.headers.get("x-internal-secret");
  if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let result: object = {};
  let error: string | null = null;
  try {
    result = await runBot();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    console.error("investing tick failed:", error);
  }
  await rest("investing_state?id=eq.1", {
    method: "PATCH",
    body: JSON.stringify({ last_tick_at: new Date().toISOString(), last_error: error }),
    prefer: "return=minimal",
  });
  return NextResponse.json(error ? { error } : result, { status: error ? 500 : 200 });
}
