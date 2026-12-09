import "server-only";
import { ProviderError } from "./higgsfield";

// Alibaba Cloud Model Studio (HappyWan): https://www.alibabacloud.com/help/en/model-studio/happywan-video-generation-api-reference
// Авторизация: "Authorization: Bearer <DASHSCOPE_API_KEY>".
// HappyWan работает только через адрес рабочего пространства: https://<WorkspaceId>.<регион>.maas.aliyuncs.com
// (общий адрес dashscope-intl.aliyuncs.com эту модель не принимает). Ключ, адрес и модель — одного региона.
const REGION = (process.env.ALIBABA_REGION || "ap-southeast-1").trim();

export function wanKey(): string | null {
  return process.env.DASHSCOPE_API_KEY?.trim() || null;
}
function wanBase(): string | null {
  const custom = process.env.ALIBABA_BASE_URL?.trim();
  if (custom) return custom.replace(/\/$/, "");
  const ws = process.env.ALIBABA_WORKSPACE_ID?.trim();
  return ws && /^[a-zA-Z0-9-]+$/.test(ws) ? `https://${ws}.${REGION}.maas.aliyuncs.com` : null;
}
// Готов ли провайдер: нужен и ключ, и адрес рабочего пространства
export const wanReady = () => Boolean(wanKey() && wanBase());

// Переопределение ID моделей через переменные окружения (например, ALIBABA_MODEL_HAPPYWAN_PRIME)
export function wanModelId(appModelId: string, fallback: string): string {
  const env = "ALIBABA_MODEL_" + appModelId.replace(/[^a-z0-9]/gi, "_").toUpperCase();
  return process.env[env]?.trim() || fallback;
}

async function wan(pathname: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const key = wanKey();
  if (!key) throw new ProviderError("Не задан ключ Alibaba Model Studio (DASHSCOPE_API_KEY)", 400);
  const base = wanBase();
  if (!base) throw new ProviderError("Не задан ID рабочего пространства Alibaba Model Studio (ALIBABA_WORKSPACE_ID)", 400);
  const res = await fetch(`${base}/${pathname.replace(/^\//, "")}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    cache: "no-store",
  });
  const text = await res.text();
  let data: unknown = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const d = (data && typeof data === "object" ? data : {}) as { code?: string; message?: string; raw?: string };
    const msg = d.message || d.raw?.slice(0, 300) || res.statusText;
    throw new ProviderError(`Alibaba ${res.status}${d.code ? ` ${d.code}` : ""}: ${msg}`, res.status);
  }
  return (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
}

// ---------- Видео (HappyWan), асинхронные задачи ----------
export async function wanSubmit(body: Record<string, unknown>): Promise<string> {
  // Без заголовка X-DashScope-Async Alibaba отвечает, что синхронный вызов не поддерживается
  const d = await wan("api/v1/services/aigc/video-generation/video-synthesis", {
    method: "POST", headers: { "X-DashScope-Async": "enable" }, body: JSON.stringify(body),
  });
  const id = String((d.output as { task_id?: string } | undefined)?.task_id ?? "");
  if (!id) throw new ProviderError("Alibaba не вернул id задачи");
  return id;
}

export type WanStatus = {
  status: "queued" | "in_progress" | "completed" | "failed" | "canceled" | "unknown";
  videoUrl?: string;
  error?: string;
  inSec?: number;  // оплаченные секунды видео на входе (usage.input_video_duration)
  outSec?: number; // оплаченные секунды результата (usage.output_video_duration)
  sr?: number;     // фактическое разрешение результата: 480, 720 или 1080 (usage.SR)
};

const num = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

export async function wanStatus(taskId: string): Promise<WanStatus> {
  const d = await wan(`api/v1/tasks/${encodeURIComponent(taskId)}`);
  const out = (d.output ?? {}) as { task_status?: string; video_url?: string; code?: string; message?: string };
  const usage = (d.usage ?? {}) as { input_video_duration?: number; output_video_duration?: number; duration?: number; SR?: number | string };
  const map: Record<string, WanStatus["status"]> = {
    PENDING: "queued", RUNNING: "in_progress", SUCCEEDED: "completed", FAILED: "failed", CANCELED: "canceled", UNKNOWN: "unknown",
  };
  const inSec = num(usage.input_video_duration);
  return {
    status: map[String(out.task_status ?? "").toUpperCase()] ?? "in_progress",
    videoUrl: out.video_url,
    error: out.message ? `${out.code ? out.code + ": " : ""}${out.message}` : undefined,
    inSec,
    // Отдельного поля может не быть — тогда результат = общая длительность минус вход
    outSec: num(usage.output_video_duration) ?? (num(usage.duration) ? Math.max(0, num(usage.duration)! - (inSec ?? 0)) || undefined : undefined),
    sr: num(usage.SR),
  };
}

// Отменить можно только задачу, которая ещё ждёт своей очереди (PENDING); запущенную Alibaba доводит до конца и считает
export async function wanCancel(taskId: string): Promise<void> {
  await wan(`api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" });
}
