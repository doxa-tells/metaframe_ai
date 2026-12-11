import "server-only";
import { after } from "next/server";
import { shouldMirror } from "./mirrorPath";

// Копия файлов студии в Supabase на время переезда (MIGRATION.md в mono, этап 2): после записи в хранилище тот же файл
// «сырьём» уходит в таблицу public.legacy_files через Data API (upsert по path). Зашифрованные файлы копируются до шифрования.
// Выключатель: без SUPABASE_URL и SUPABASE_SERVICE_KEY функции сразу возвращаются — студия работает как раньше.
// Копия не задерживает ответ (after) и не ломает студию: любые ошибки — только в журнал, без содержимого и ключей.
// Пропущенное или пришедшее не по порядку чинит сверка POST /api/admin/mirror.

const URL_ = (process.env.SUPABASE_URL || "").trim().replace(/\/$/, "");
const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
export const mirrorOn = Boolean(URL_ && KEY);
const TIMEOUT = 3000;

export type Row = { path: string; body: unknown; etag: string | null; deleted_at: string | null };

function headers(extra: Record<string, string> = {}): Record<string, string> {
  // Новые ключи Supabase (sb_secret_…) идут только в apikey, старый service_role (JWT) — ещё и как Bearer
  const h: Record<string, string> = { apikey: KEY, ...extra };
  if (!KEY.startsWith("sb_")) h.Authorization = `Bearer ${KEY}`;
  return h;
}

async function call(path: string, init: RequestInit, timeout = TIMEOUT): Promise<Response> {
  const r = await fetch(`${URL_}/rest/v1/${path}`, { ...init, cache: "no-store", signal: AbortSignal.timeout(timeout), headers: headers(init.headers as Record<string, string>) });
  if (!r.ok) throw new Error(`Supabase ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r;
}

// Запись строк (upsert по path). Для сверки — с ожиданием и длинным тайм-аутом
export async function upsertRows(rows: Row[], timeout = TIMEOUT): Promise<void> {
  if (!rows.length) return;
  await call("legacy_files?on_conflict=path", {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(rows),
  }, timeout);
}

// Строки таблицы: по списку путей или по порядку после пути after (для поиска удалённых)
export async function selectRows(q: string): Promise<{ path: string; etag: string | null; deleted_at: string | null }[]> {
  return (await call(`legacy_files?select=path,etag,deleted_at&${q}`, { method: "GET" }, 20_000)).json();
}

// Записи одного пути идут по очереди, чтобы в таблицу не легла более старая версия
const chains = new Map<string, Promise<void>>();
function enqueue(path: string, run: () => Promise<void>) {
  const prev = chains.get(path) ?? Promise.resolve();
  const next = prev.then(run).catch((e) => console.error(`[mirror] ${path}: ${(e as Error).message}`));
  chains.set(path, next);
  void next.then(() => { if (chains.get(path) === next) chains.delete(path); });
  return next;
}

function background(task: Promise<void>) {
  // Вне запроса (например, внутри другого after) after недоступен — тогда просто не ждём
  try { after(() => task); } catch { void task; }
}

export function mirrorPut(path: string, data: unknown, etag?: string | null): void {
  if (!mirrorOn || !shouldMirror(path)) return;
  const body = JSON.parse(JSON.stringify(data ?? null));
  background(enqueue(path, () => upsertRows([{ path, body, etag: etag ?? null, deleted_at: null }])));
}

export function mirrorDelete(paths: string[]): void {
  if (!mirrorOn) return;
  const at = new Date().toISOString();
  for (const path of paths.filter(shouldMirror)) {
    background(enqueue(path, () => upsertRows([{ path, body: null, etag: null, deleted_at: at }])));
  }
}
