import { NextResponse, type NextRequest } from "next/server";
import { AUTH_COOKIE, readSession } from "./lib/session";
import { getMaintenance } from "./lib/maintenance";

// Открыто без входа: вход и регистрация, правила, вход через Google, ссылки из писем, сброс пароля.
// /api/cron/sweep — будильник воркера хранилища: внутри проверяется подпись
// /api/admin/mirror — сверка копии в Supabase: внутри проверяется токен MIRROR_TOKEN или сессия владельца
const PUBLIC = new Set([
  "/login", "/api/login", "/api/register", "/terms",
  "/api/auth/google", "/api/auth/google/callback", "/api/auth/verify", "/api/auth/reset", "/reset",
  "/api/cron/sweep", "/api/admin/mirror", "/api/admin/env-export",
  // Гайды: открыты без входа; вторую половину статьи страница отдаёт только вошедшим (см. app/guides)
  "/guides", "/guides/blender",
]);

// Открыто и во время техработ: вход (владельцу; пользователя /api/login сам не пустит), правила,
// будильник задач (доводит запущенные генерации) и сверка копии в Supabase
const OPEN_IN_MAINTENANCE = new Set(["/login", "/api/login", "/terms", "/api/cron/sweep", "/api/admin/mirror", "/api/admin/env-export"]);

// Техработы: страницы показывают экран техработ, API отвечает 503 с пометкой maintenance (клиент перезагрузит страницу)
function closed(req: NextRequest, message: string) {
  const { pathname } = req.nextUrl;
  const page = !pathname.startsWith("/api/") || (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html"));
  if (!page) return NextResponse.json({ error: message, maintenance: true }, { status: 503, headers: { "Retry-After": "600" } });
  const url = req.nextUrl.clone();
  url.pathname = "/maintenance";
  url.search = "";
  return NextResponse.rewrite(url);
}

// Всё приложение закрыто входом (владелец — APP_PASSWORD, пользователи — почта и пароль или Google), кроме списка выше.
// Здесь проверяется только подпись cookie; статус аккаунта (бан, заморозка) проверяют API и страницы.
export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const session = await readSession(req.cookies.get(AUTH_COOKIE)?.value);
  if (session?.role !== "admin" && !OPEN_IN_MAINTENANCE.has(pathname)) {
    const m = await getMaintenance();
    if (m.on) return closed(req, m.message);
  }
  if (pathname === "/maintenance") {
    const url = req.nextUrl.clone();
    url.pathname = "/";
    url.search = "";
    return NextResponse.redirect(url);
  }
  if (PUBLIC.has(pathname)) return NextResponse.next();
  // Колбэк Vercel Blob о завершении загрузки подписан самим Blob
  if (pathname === "/api/upload/blob" && req.headers.get("x-vercel-signature")) return NextResponse.next();
  const ok = Boolean(session);
  if (ok) return NextResponse.next();
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Нужен вход" }, { status: 401 });
  }
  // Показываем вход прямо по этому адресу (без перенаправления) — так пользователь
  // остаётся на metaframe.ltd/studio, даже когда студия открыта через лендинг
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.rewrite(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.png|apple-icon.png|logo.png|mock.mp4|assets/|presentation).*)"],
};
