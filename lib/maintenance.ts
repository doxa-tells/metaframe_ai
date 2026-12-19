import "server-only";
import { putJSON, readAnyJSON } from "./storage";

// Режим техработ: студия закрыта для всех, кроме владельца. Нужен на время переезда на новый сервер,
// чтобы пользователи не работали в двух версиях сразу. Флаг лежит в хранилище, его включает владелец в админке.
// Пока режим включён, proxy.ts отдаёт пользователям экран техработ, а API — 503; задачи, запущенные до включения,
// доводит до конца будильник /api/cron/sweep (кредиты за неудачные возвращаются как обычно).
export type Maintenance = { on: boolean; message: string; since?: number };

const KEY = "settings/maintenance.json";
export const DEFAULT_MESSAGE = "Идут технические работы: переносим студию на новый сервер. Баланс, генерации и настройки сохранятся. Скоро вернёмся.";
const TTL = 10_000;

let cache: { at: number; value: Maintenance } | null = null;

function clean(d: unknown): Maintenance {
  const o = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
  const message = typeof o.message === "string" && o.message.trim() ? o.message.trim().slice(0, 500) : DEFAULT_MESSAGE;
  return { on: o.on === true, message, since: typeof o.since === "number" ? o.since : undefined };
}

// Читается из хранилища не чаще раза в 10 секунд на копию функции. Хранилище не ответило — остаётся прежнее
// значение (при первом чтении — «выключено»: недоступное хранилище не должно закрывать студию)
export async function getMaintenance(fresh = false): Promise<Maintenance> {
  if (!fresh && cache && Date.now() - cache.at < TTL) return cache.value;
  try {
    const r = await readAnyJSON(KEY);
    cache = { at: Date.now(), value: clean(r?.data) };
  } catch (e) {
    console.error("[maintenance] не прочитать флаг:", (e as Error).message);
    if (!cache) return { on: false, message: DEFAULT_MESSAGE };
    cache = { at: Date.now(), value: cache.value };
  }
  return cache.value;
}

export async function setMaintenance(on: boolean, message?: string): Promise<Maintenance> {
  const prev = await getMaintenance(true);
  const value = clean({ on, message: message ?? prev.message, since: on ? (prev.on ? prev.since : Date.now()) : undefined });
  await putJSON(KEY, value);
  cache = { at: Date.now(), value };
  return value;
}
