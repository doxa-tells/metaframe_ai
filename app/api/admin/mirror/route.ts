import { NextResponse, type NextRequest } from "next/server";
import { timingSafeEqual } from "crypto";
import { errorResponse } from "@/lib/http";
import { requireCtx } from "@/lib/me";
import { mirrorFill } from "@/lib/mirrorFill";

export const maxDuration = 60;

// Заливка и сверка копии файлов в Supabase (переезд, MIGRATION.md в mono). Вызывать, пока done не станет true,
// передавая cursor из прошлого ответа. Доступ — владелец по сессии или заголовок Authorization: Bearer <MIRROR_TOKEN>
// (для запуска по расписанию без браузера; адрес открыт в proxy.ts, без верного токена — проверка сессии владельца).
function byToken(req: NextRequest): boolean {
  const want = (process.env.MIRROR_TOKEN || "").trim();
  const got = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (want.length < 32 || !got) return false;
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  try {
    if (!byToken(req)) await requireCtx({ admin: true });
    const body = (await req.json().catch(() => ({}))) as { cursor?: unknown };
    const cursor = typeof body.cursor === "string" && body.cursor.length < 4096 ? body.cursor : undefined;
    const r = await mirrorFill(cursor, 45_000);
    if (r.errors.length) console.error(`[mirror] сверка: ошибок ${r.errors.length}, первая — ${r.errors[0]}`);
    return NextResponse.json({ ...r, errors: r.errors.slice(0, 50) });
  } catch (e) {
    return errorResponse(e);
  }
}
