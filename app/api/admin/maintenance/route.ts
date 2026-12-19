import { NextResponse } from "next/server";
import { errorResponse, readJsonBody } from "@/lib/http";
import { requireCtx } from "@/lib/me";
import { DEFAULT_MESSAGE, getMaintenance, setMaintenance } from "@/lib/maintenance";
import { logAction } from "@/lib/modlog";

// Режим техработ: GET — состояние, POST { on, message? } — включить или выключить. Только владелец
export async function GET() {
  try {
    await requireCtx({ admin: true });
    return NextResponse.json({ ...(await getMaintenance(true)), defaultMessage: DEFAULT_MESSAGE });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    await requireCtx({ admin: true });
    const b = await readJsonBody<{ on?: unknown; message?: unknown }>(req, 8192);
    if (typeof b.on !== "boolean") return NextResponse.json({ error: "Нет on" }, { status: 400 });
    const message = typeof b.message === "string" ? b.message : undefined;
    const m = await setMaintenance(b.on, message);
    await logAction({ actor: "admin", action: "maintenance", reason: m.on ? m.message : undefined, meta: { on: m.on } }).catch(() => {});
    return NextResponse.json({ ...m, defaultMessage: DEFAULT_MESSAGE });
  } catch (e) {
    return errorResponse(e);
  }
}
