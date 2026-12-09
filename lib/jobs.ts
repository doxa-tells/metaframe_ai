import "server-only";
import { randomUUID } from "crypto";
import {
  GenRequest, Kind, ProviderId, buildHiggsfieldBody, buildArkImageBody, buildArkVideoBody, arkVideoActualUsd, buildWanBody, wanActualUsd, WAN_MODEL_IDS, estimateCost, getModel, getMode, validateRequest, normalizeRequest, resolveRequest, buildOmniPlan, ARK_MODEL_IDS,
} from "./models";
import { describeNetError } from "./net";
import { putFile, putJSON, putPrivateJSON, readPrivateJSON, listItems, readJSON, deleteItems, readLocalFile, toAbsolute, localKeyOf, isOwnMediaUrl, OWN_MEDIA_ERROR, StoredItem } from "./storage";
import * as hf from "./providers/higgsfield";
import { nanoBananaGenerate, nanoModelId, fetchAsInline, omniSubmit, omniStatus, omniDownload, omniCancel, omniDelete, INLINE_IMAGE_MAX, INLINE_VIDEO_MAX } from "./providers/google";
import * as ark from "./providers/byteplus";
import * as wan from "./providers/alibaba";
import { withBase } from "./base";

export type JobStatus = "queued" | "in_progress" | "completed" | "failed" | "nsfw" | "canceled";
export type JobOutput = { url: string; type: "image" | "video"; thumb?: string }; // thumb — лёгкая превью-картинка для сетки

export type JobRecord = {
  id: string;
  kind: Kind;
  modelId: string;
  modeId: string;
  prompt: string;
  params: Record<string, unknown>;
  inputs: Record<string, string[]>;
  cost: number;
  provider: "google" | "higgsfield" | "byteplus" | "alibaba" | "mock";
  providerRequestId?: string;
  status: JobStatus;
  outputs: JobOutput[];
  error?: string;
  createdAt: number;
  finishedAt?: number;
  userId?: string; // кто запустил (для пользователей; у владельца пусто)
  credits?: number; // сколько кредитов списано у пользователя
  ip?: string; // только в старых записях: адрес запуска больше не сохраняется в задаче
};

export const MOCK = process.env.MOCK_PROVIDERS === "1";
export const TERMINAL: JobStatus[] = ["completed", "failed", "nsfw", "canceled"];

// id = <kind>_<обратная метка времени>_<случайное>, чтобы новые шли первыми при сортировке по имени
// У пользователей к id добавляется их uid, а задачи лежат в их собственной папке u/<uid>/jobs/
export function newJobId(kind: Kind, uid = ""): string {
  const inv = String(9_999_999_999_999 - Date.now()).padStart(13, "0");
  return `${kind}_${inv}_${randomUUID().slice(0, 8)}${uid ? `_${uid}` : ""}`;
}
export function parseJobId(id: string): { kind: Kind; base: string; uid: string } | null {
  const m = /^(image|video)_(\d{13}_[a-f0-9]{8})(?:_(u[a-f0-9]{10}))?$/.exec(id);
  return m ? { kind: m[1] as Kind, base: m[2], uid: m[3] ?? "" } : null;
}
// Чья задача: "" — владельца, иначе uid пользователя; null — некорректный id
export const jobScope = (id: string): string | null => parseJobId(id)?.uid ?? null;
const scopeRoot = (scope: string) => (scope ? `u/${scope}/jobs/` : "jobs/");
const jobPrefix = (id: string) => {
  const p = parseJobId(id)!;
  return `${scopeRoot(p.uid)}${p.kind}/${p.base}.`;
};
const pendingPath = (id: string) => `${jobPrefix(id)}p.json`;
const donePath = (id: string) => `${jobPrefix(id)}d.json`;

function extFrom(contentType: string | null, url: string, type: "image" | "video"): string {
  const ct = (contentType || "").split(";")[0];
  const map: Record<string, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
    "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "image/svg+xml": "svg",
  };
  if (map[ct]) return map[ct];
  const m = /\.([a-z0-9]{2,4})(?:\?|$)/i.exec(url);
  if (m) return m[1].toLowerCase();
  return type === "video" ? "mp4" : "png";
}

// Копируем результат к себе: Higgsfield удаляет файлы через 7 дней
// Превью для сетки галереи: webp до 800 px по большей стороне (оригинал остаётся для просмотра и скачивания)
export async function makeThumb(id: string, index: number, buf: Buffer): Promise<string | undefined> {
  try {
    const sharp = (await import("sharp")).default;
    const out = await sharp(buf, { failOn: "none" }).rotate()
      .resize({ width: 800, height: 800, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 78 }).toBuffer();
    if (out.length >= buf.length) return undefined; // превью не легче оригинала — не нужно
    return await putFile(`out/${id}/${index}.thumb.webp`, out, "image/webp");
  } catch (e) {
    console.warn("thumb failed", (e as Error).message);
    return undefined;
  }
}

async function copyOutput(id: string, index: number, out: JobOutput): Promise<JobOutput> {
  if (out.url.startsWith("/") || out.url.includes(`/out/${id}/`)) return out; // уже в нашем хранилище
  const r = await fetch(out.url, { cache: "no-store" });
  if (!r.ok || !r.body) return out; // оставим исходную ссылку
  const ct = r.headers.get("content-type") || (out.type === "video" ? "video/mp4" : "image/png");
  const pathname = `out/${id}/${index}.${extFrom(ct, out.url, out.type)}`;
  if (out.type === "image") {
    const buf = Buffer.from(await r.arrayBuffer());
    const url = await putFile(pathname, buf, ct);
    return { ...out, url, thumb: await makeThumb(id, index, buf) };
  }
  const url = await putFile(pathname, r.body, ct);
  return { ...out, url };
}

// Догенерация превью для старых результатов (вызывается из галереи постепенно)
export async function ensureThumbs(ids: string[], origin: string): Promise<JobRecord[]> {
  const updated: JobRecord[] = [];
  for (const id of ids.slice(0, 8)) {
    if (!parseJobId(id)) continue;
    const files = await findJobFiles(id);
    if (!files.done) continue;
    const rec = await readJSON<JobRecord>(files.done);
    if (!rec || rec.status !== "completed") continue;
    let changed = false;
    const outputs: JobOutput[] = [];
    for (let i = 0; i < rec.outputs.length; i++) {
      const o = rec.outputs[i];
      if (o.type !== "image" || o.thumb || /\.svg(\?|$)/i.test(o.url)) { outputs.push(o); continue; }
      try {
        const lk = localKeyOf(o.url);
        const buf = lk ? await readLocalFile(lk) : Buffer.from(await (await fetch(toAbsolute(o.url, origin), { cache: "no-store" })).arrayBuffer());
        const thumb = buf ? await makeThumb(id, i, buf) : undefined;
        // «-» — превью не нужно (оригинал и так лёгкий), чтобы не пытаться снова
        outputs.push({ ...o, thumb: thumb ?? "-" });
        changed = true;
      } catch { outputs.push(o); }
    }
    if (changed) {
      const next = { ...rec, outputs };
      await putJSON(donePath(id), next);
      updated.push(next);
    }
  }
  return updated;
}

async function loadInline(url: string, origin: string, maxBytes = INLINE_IMAGE_MAX) {
  const lk = localKeyOf(url);
  if (lk) {
    const buf = await readLocalFile(lk);
    if (!buf) throw new hf.ProviderError("Референс не найден", 400);
    const ext = url.split(".").pop()?.toLowerCase();
    const mimeType = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp"
      : ext === "mp4" ? "video/mp4" : ext === "mov" ? "video/quicktime" : ext === "webm" ? "video/webm" : "image/png";
    return { mimeType, data: buf.toString("base64") };
  }
  return fetchAsInline(toAbsolute(url, origin), maxBytes);
}

// BytePlus принимает публичные URL или data URI; локальные файлы (режим разработки) отдаём как data URI
async function toProviderUrl(url: string, origin: string): Promise<string> {
  if (localKeyOf(url)) {
    const inl = await loadInline(url, origin);
    return `data:${inl.mimeType};base64,${inl.data}`;
  }
  return toAbsolute(url, origin);
}

function mockSvg(prompt: string, seed: number, aspect = "3:4"): string {
  const hue = seed % 360;
  const m = /^(\d+):(\d+)$/.exec(aspect);
  const W = m ? Math.round(1024 * Math.sqrt(Number(m[1]) / Number(m[2]))) : 768;
  const H = m ? Math.round(1024 * Math.sqrt(Number(m[2]) / Number(m[1]))) : 1024;
  const safe = prompt.replace(/[<>&"]/g, " ").slice(0, 60);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,45%)"/><stop offset="1" stop-color="hsl(${(hue + 80) % 360},70%,20%)"/></linearGradient></defs>
<rect width="${W}" height="${H}" fill="url(#g)"/><text x="40" y="${H - 44}" fill="white" font-family="sans-serif" font-size="28" opacity=".85">MOCK · ${safe}</text></svg>`;
}

// Синхронные генерации (Nano Banana, Seedream): сразу пишем запись «в процессе»,
// чтобы карточка не пропадала при перезагрузке страницы или переходе между разделами
const SYNC_TIMEOUT_MS = 330_000;
async function runSync(base: JobRecord, work: () => Promise<Partial<JobRecord>>): Promise<JobRecord> {
  await putJSON(pendingPath(base.id), { ...base, status: "in_progress", providerRequestId: `sync:${base.createdAt}` });
  await writeMark(base.id, "s", false, { providerRequestId: `sync:${base.createdAt}` }).catch(() => {});
  let rec: JobRecord;
  try {
    rec = { ...base, ...(await work()), finishedAt: Date.now() };
  } catch (e) {
    const where = base.provider === "google" ? "Google Gemini" : base.provider === "byteplus" ? "BytePlus" : "провайдером";
    rec = { ...base, status: "failed", cost: 0, error: describeNetError(e, where).message, finishedAt: Date.now() };
  }
  await putJSON(donePath(base.id), rec);
  await afterDone(rec);
  const files = await findJobFiles(base.id).catch(() => null);
  if (files?.pending) await deleteItems([files.pending]).catch(() => {});
  return rec;
}

// Кто запускает задачу. id — заранее выданный (по нему уже списаны кредиты и занят слот),
// active — снимок активных задач, полученный при занятии слота (чтобы не листать хранилище второй раз)
export type JobOwner = { id?: string; uid?: string; souls?: string[]; credits?: number; active?: ActiveMark[] };

export async function createJob(raw: GenRequest, origin: string, who: JobOwner = {}): Promise<JobRecord> {
  // Без uid запрос пришёл от владельца: ему доступны и модели на проверке
  const norm = normalizeRequest(raw, { owner: !who.uid });
  if (!norm.ok) throw new hf.ProviderError(norm.error, 400);
  const asked = norm.req;
  const err = validateRequest(asked);
  if (err) throw new hf.ProviderError(err, 400);
  // Пользователь может брать только своих персонажей Soul ID
  const soulId = asked.params.custom_reference_id;
  if (who.uid && soulId && !(who.souls ?? []).includes(String(soulId))) {
    throw new hf.ProviderError("Этот Soul ID вам недоступен — создайте своего персонажа", 403);
  }
  // Рефы пользователя — только файлы из хранилища студии (см. isOwnMediaUrl)
  if (who.uid) assertOwnMedia(Object.values(asked.inputs).flat());
  // В записи задачи остаётся режим, выбранный в интерфейсе; провайдеру уходит фактический
  const req = resolveRequest(asked);
  const model = getModel(req.modelId)!;
  const mode = getMode(model, asked.modeId);
  const id = who.id && jobScope(who.id) === (who.uid ?? "") && parseJobId(who.id)?.kind === model.kind ? who.id : newJobId(model.kind, who.uid ?? "");
  const base: JobRecord = {
    id, kind: model.kind, modelId: model.id, modeId: mode.id,
    prompt: asked.prompt.trim(), params: asked.params, inputs: asked.inputs,
    cost: estimateCost(asked), provider: MOCK ? "mock" : model.provider,
    status: "queued", outputs: [], createdAt: Date.now(),
    ...(who.uid ? { userId: who.uid } : {}), ...(who.credits ? { credits: who.credits } : {}),
  };
  const lane = laneOf(model);

  // ---------- Синхронные генерации (картинки Google и BytePlus): результат приходит в этом же запросе ----------
  if (lane === "s") {
    if (MOCK) {
      return runSync(base, async () => {
        await new Promise((r) => setTimeout(r, 4000)); // имитация времени генерации
        // Слово mock-block в промпте имитирует отказ модерации (проверка учёта нарушений)
        if (/mock-block/.test(base.prompt)) return { status: "failed", cost: 0, outputs: [], error: "Google: заблокировано (IMAGE_SAFETY)" };
        const n = Number(req.params.count ?? req.params.batch_size ?? 1) || 1;
        const outputs: JobOutput[] = [];
        for (let i = 0; i < n; i++) {
          const url = await putFile(`out/${id}/${i}.svg`, mockSvg(base.prompt, Date.now() + i * 47, String(req.params.aspect_ratio ?? "3:4")), "image/svg+xml");
          outputs.push({ url, type: "image" });
        }
        return { status: "completed", outputs };
      });
    }
    if (model.provider === "google") {
      return runSync(base, async () => {
        const refs = await Promise.all((req.inputs.refs ?? []).filter(Boolean).map((u) => loadInline(u, origin)));
        const count = Math.min(4, Math.max(1, Number(req.params.count ?? 1) || 1));
        const sizable = getMode(model, req.modeId).params.some((x) => x.key === "image_size");
        const results = await Promise.allSettled(
          Array.from({ length: count }, () => nanoBananaGenerate({
            prompt: base.prompt, refs,
            model: nanoModelId(model.id),
            aspectRatio: String(req.params.aspect_ratio ?? "auto"),
            // Размер шлём только тем моделям, у которых он выбирается (у Lite — всегда 1K по умолчанию)
            imageSize: sizable ? String(req.params.image_size ?? "2K") : undefined,
            thinking: req.params.thinking ? String(req.params.thinking) : undefined,
          })),
        );
        const images = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
        if (!images.length) {
          const first = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
          throw first?.reason ?? new Error("Нет результата");
        }
        const outputs: JobOutput[] = [];
        for (let i = 0; i < images.length; i++) {
          const img = images[i];
          const url = await putFile(`out/${id}/${i}.${extFrom(img.mimeType, "", "image")}`, img.data, img.mimeType);
          outputs.push({ url, type: "image", thumb: await makeThumb(id, i, img.data) });
        }
        // Платим только за реально полученные картинки
        return { status: "completed", outputs, cost: Math.round((base.cost / count) * images.length * 10000) / 10000 };
      });
    }
    // Seedream (BytePlus)
    const arkModel = ark.arkModelId(model.id, ARK_MODEL_IDS[model.id]);
    const refs = await Promise.all((req.inputs.refs ?? []).filter(Boolean).map((u) => toProviderUrl(u, origin)));
    return runSync(base, async () => {
      const count = Math.min(4, Math.max(1, Number(req.params.count ?? 1) || 1));
      const body = buildArkImageBody(req, arkModel, refs);
      const results = await Promise.allSettled(Array.from({ length: count }, () => ark.seedreamGenerate(body)));
      const urls = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
      if (!urls.length) {
        const first = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
        throw first?.reason ?? new Error("Нет результата");
      }
      const outputs: JobOutput[] = [];
      for (let i = 0; i < urls.length; i++) outputs.push(await copyOutput(id, i, { url: urls[i], type: "image" }));
      return { status: "completed", outputs, cost: Math.round((base.cost / count) * urls.length * 10000) / 10000 };
    });
  }

  // ---------- Асинхронные генерации (всё через Higgsfield, видео BytePlus и Google) ----------
  // У провайдера ограничено число одновременных задач на аккаунт. Свободного места нет (или кто-то уже ждёт) —
  // задача встаёт в очередь студии и стартует сама, когда слот освободится (см. startQueued)
  const all = who.active ?? (await listActive().catch(() => [] as ActiveMark[]));
  const now = Date.now();
  const running = all.filter((m) => m.lane === lane && !m.queued && m.id !== id && freshMark(m, now)).length;
  const waiting = all.some((m) => m.lane === lane && m.queued);
  if (running >= laneCap(lane) || waiting) {
    const rec: JobRecord = { ...base, providerRequestId: `wait:${base.createdAt}` };
    await putJSON(pendingPath(id), rec);
    await writeMark(id, lane, true, { providerRequestId: rec.providerRequestId!, origin });
    await dropMarks(id, { keepQueued: true });
    return rec;
  }
  const started = await submitAsync(base, req, origin);
  const rec: JobRecord = { ...base, ...started };
  await putJSON(pendingPath(id), rec);
  await writeMark(id, lane, false, { providerRequestId: rec.providerRequestId! }).catch(() => {});
  return rec;
}

function assertOwnMedia(urls: string[]) {
  for (const u of urls) {
    if (isOwnMediaUrl(u) || (MOCK && u === withBase("/mock.mp4"))) continue;
    throw new hf.ProviderError(OWN_MEDIA_ERROR, 400);
  }
}

// Отправка задачи провайдеру. Возвращает, чем дополнить запись: id запроса у провайдера, статус, уточнённую стоимость
async function submitAsync(base: JobRecord, req: GenRequest, origin: string): Promise<Partial<JobRecord> & { providerRequestId: string }> {
  const model = getModel(req.modelId)!;
  const uid = base.userId ?? "";
  if (MOCK) return { providerRequestId: `mock:${Date.now()}` };

  if (model.provider === "google") {
    const plan = buildOmniPlan(req);
    const media = await Promise.all(plan.media.map(async (m) => ({ kind: m.kind, ...(await loadInline(m.url, origin, m.kind === "video" ? INLINE_VIDEO_MAX : INLINE_IMAGE_MAX)) })));
    const body: Record<string, unknown> = {
      input: media.length
        ? [...media.map((m) => ({ type: m.kind, data: m.data, mime_type: m.mimeType })), ...(plan.text ? [{ type: "text", text: plan.text }] : [])]
        : plan.text,
      response_format: plan.responseFormat,
    };
    if (plan.task) body.generation_config = { video_config: { task: plan.task } };
    return { providerRequestId: `omni:${await omniSubmit(body)}` };
  }

  if (model.provider === "byteplus") {
    const arkModel = ark.arkModelId(model.id, ARK_MODEL_IDS[model.id]);
    const conv: Record<string, string[]> = {};
    const { arkInputFor } = await import("./precheck");
    for (const [k, v] of Object.entries(req.inputs ?? {})) {
      conv[k] = await Promise.all((v ?? []).filter(Boolean).map(async (u) => (await arkInputFor(u, uid)) ?? toProviderUrl(u, origin)));
    }
    let cost = base.cost;
    const send = async (inputs: Record<string, string[]>) => {
      const body = buildArkVideoBody({ ...req, inputs }, arkModel);
      try {
        return await ark.seedanceSubmit(body);
      } catch (e) {
        if (!SD_EDIT_ERR.test((e as Error).message)) throw e;
        // Правка видео: результат будет длиной с исходник. Пользователю не даём запустить дороже, чем он оплатил
        const asked = Number(req.params?.duration ?? 5);
        const len = await longestVideoRef(req, origin);
        const need = len ? Math.ceil(len) : null;
        if (uid && (!need || need > asked)) {
          throw new hf.ProviderError(need
            ? `Seedance правит видео целиком, результат будет длиной с исходник — ${String(len).replace(".", ",")} с. Поставьте длительность ${need} с и запустите снова`
            : "Seedance правит видео целиком, результат будет длиной с исходник. Поставьте длительность, равную длине видео-референса (с округлением вверх)", 400);
        }
        if (need) cost = Math.round((base.cost / Math.max(1, asked)) * need * 10000) / 10000;
        return await ark.seedanceSubmit({ ...body, duration: -1, ratio: "adaptive" });
      }
    };
    let taskId: string;
    try {
      taskId = await send(conv);
    } catch (e) {
      // Ассет успел исчезнуть из библиотеки BytePlus — повторяем с обычными ссылками (Seedance проверит рефы сам)
      if (!/asset[^.]*not found/i.test((e as Error).message)) throw e;
      const plain: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(req.inputs ?? {})) plain[k] = await Promise.all((v ?? []).filter(Boolean).map((u) => toProviderUrl(u, origin)));
      taskId = await send(plain);
    }
    return { providerRequestId: `ark:${taskId}`, cost };
  }

  if (model.provider === "alibaba") {
    // Alibaba сам скачивает референсы по ссылкам: хранилище студии отдаёт uploads/ и out/ без секрета
    const inputs: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(req.inputs ?? {})) inputs[k] = await Promise.all((v ?? []).filter(Boolean).map((u) => toProviderUrl(u, origin)));
    const taskId = await wan.wanSubmit(buildWanBody({ ...req, inputs }, wan.wanModelId(model.id, WAN_MODEL_IDS[model.id])));
    return { providerRequestId: `wan:${taskId}` };
  }

  // Higgsfield: ключ идемпотентности — id задачи, повторная отправка не создаёт вторую генерацию
  const absInputs: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(req.inputs ?? {})) absInputs[k] = (v ?? []).filter(Boolean).map((u) => toAbsolute(u, origin));
  const { endpoint, body } = buildHiggsfieldBody({ ...req, inputs: absInputs });
  const sub = await hf.submit(endpoint, body, base.id).catch((e) => { throw SD_EDIT_ERR.test((e as Error).message) ? new hf.ProviderError(HF_EDIT_TEXT, 400) : e; });
  return { providerRequestId: sub.request_id, status: (sub.status as JobStatus) || "queued" };
}

// Seedance сам решает по промпту, что это правка видео, и тогда требует duration = -1 и ratio = adaptive:
// длина и формат результата берутся из исходного видео
const SD_EDIT_ERR = /TaskTypeConstraint|interpreted as video editing/i;
async function longestVideoRef(req: GenRequest, origin: string): Promise<number | null> {
  const vids = (req.inputs?.video_urls ?? []).filter(Boolean);
  if (!vids.length) return null;
  const { videoSeconds } = await import("./mediaprobe");
  const secs = (await Promise.all(vids.map((u) => videoSeconds(u, origin).catch(() => null)))).filter((x): x is number => !!x);
  return secs.length ? Math.max(...secs) : null;
}
const HF_EDIT_TEXT = "Seedance понял промпт как правку видео: длину и формат он берёт из исходного видео. Через Higgsfield так нельзя — запустите на «Seedance 2.5» (BytePlus), там студия подставит их сама";

async function findJobFiles(id: string): Promise<{ pending?: StoredItem; done?: StoredItem }> {
  const { items } = await listItems(jobPrefix(id), 10);
  return {
    pending: items.find((i) => i.pathname.endsWith(".p.json")),
    done: items.find((i) => i.pathname.endsWith(".d.json")),
  };
}

async function finalize(id: string, patch: Partial<JobRecord>): Promise<JobRecord | null> {
  const files = await findJobFiles(id);
  if (files.done) return readJSON<JobRecord>(files.done);
  if (!files.pending) return null;
  const rec = await readJSON<JobRecord>(files.pending);
  if (!rec) return null;
  const outputs: JobOutput[] = [];
  for (let i = 0; i < (patch.outputs ?? []).length; i++) {
    outputs.push(await copyOutput(id, i, patch.outputs![i]));
  }
  const done: JobRecord = { ...rec, ...patch, outputs, finishedAt: Date.now() };
  if (done.status !== "completed") done.cost = 0;
  await putJSON(donePath(id), done);
  await deleteItems([files.pending]).catch(() => {});
  await afterDone(done);
  return done;
}

// ---------- Активные задачи: слоты пользователя, потолок провайдера, очередь ----------
// На каждую незавершённую задачу в хранилище лежит метка pending-index/<id>~<полоса>~<r|q>.json.
// Имя метки говорит всё нужное, поэтому один листинг папки даёт полную картину без чтения файлов:
//   — чья задача и какого вида (из id) → сколько генераций пользователь ведёт одновременно;
//   — полоса: s — синхронная (без потолка), h — Higgsfield, b — видео BytePlus, a — видео Alibaba, g — видео Google, m — тестовый режим;
//   — r — занимает слот провайдера (или вот-вот займёт), q — ждёт в очереди студии.
// По этим же меткам сервер сам доводит задачи, даже если вкладку закрыли (sweepPending).
export type Lane = "s" | "g" | "h" | "x" | "b" | "f" | "a" | "m";
export type ActiveMark = { id: string; kind: Kind; uid: string; lane: Lane | "?"; queued: boolean; at: number; item: StoredItem };

// Полоса — отдельный счётчик одновременных задач у провайдера. У BytePlus лимит считается на модель,
// поэтому Seedance Flash идёт своей полосой и не занимает слоты основной Seedance
export function laneOf(model: { id?: string; provider: ProviderId; kind: Kind }): Lane {
  if (MOCK) return model.kind === "image" ? "s" : "m";
  if (model.provider === "higgsfield") return model.id === "magi-2" ? "x" : "h";
  if (model.kind === "image") return "s";
  if (model.provider === "google") return "g";
  if (model.provider === "alibaba") return "a";
  return model.id === "seedance-2.5-flash" ? "f" : "b";
}
// Сколько задач студия держит у провайдера одновременно (сверх этого — очередь). Меняется переменными
// CAP_HIGGSFIELD, CAP_BYTEPLUS, CAP_BYTEPLUS_FLASH, CAP_GOOGLE: ставьте чуть ниже лимита одновременных задач в консоли провайдера
// (BytePlus, аккаунт организации: по 10 на Seedance 2.5 и на Seedance 2.5 Flash — отсюда 8 по умолчанию)
// MAGI-2: Higgsfield ведёт одну генерацию за раз, вторая ждёт у них — так между задачами нет простоя (CAP_HIGGSFIELD_MAGI)
const LANE_ENV: Record<string, string> = { g: "GOOGLE", h: "HIGGSFIELD", x: "HIGGSFIELD_MAGI", b: "BYTEPLUS", f: "BYTEPLUS_FLASH", a: "ALIBABA", m: "MOCK" };
// HappyWan: в консоли Model Studio у модели «Concurrency: 1, Queue Limit: 10» (09.12.2026) — Alibaba ведёт одну задачу,
// следующая ждёт у него, так между задачами нет простоя; остальные ждут в очереди студии. Поднимут лимит — поднять CAP_ALIBABA
const LANE_DEFAULT: Record<string, number> = { x: 2, a: 2 };
export function laneCap(lane: Lane | "?"): number {
  if (!LANE_ENV[lane]) return Infinity;
  const n = Number(process.env[`CAP_${LANE_ENV[lane]}`]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : LANE_DEFAULT[lane] ?? 8;
}

const MARK_RE = /^pending-index\/((?:image|video)_\d{13}_[a-f0-9]{8}(?:_u[a-f0-9]{10})?)(?:~([sghxbfam])~([rq]))?\.json$/;
const markPath = (id: string, lane: Lane, queued: boolean) => `pending-index/${id}~${lane}~${queued ? "q" : "r"}.json`;
const createdAtOf = (id: string) => 9_999_999_999_999 - Number(id.split("_")[1]);
// Метка без движения дольше этого срока слот не держит (задача зависла или метку не убрали — её подберёт sweepPending)
const STALE_MS: Record<Kind, number> = { image: 20 * 60_000, video: 3 * 3_600_000 };
const freshMark = (m: ActiveMark, now = Date.now()) => m.queued || now - m.at < STALE_MS[m.kind];

export async function listActive(): Promise<ActiveMark[]> {
  const out: ActiveMark[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const r = await listItems("pending-index/", 1000, cursor);
    for (const it of r.items) {
      const m = MARK_RE.exec(it.pathname);
      const p = m ? parseJobId(m[1]) : null;
      if (!m || !p) continue;
      out.push({ id: m[1], kind: p.kind, uid: p.uid, lane: (m[2] as Lane | undefined) ?? "?", queued: m[3] === "q", at: createdAtOf(m[1]), item: it });
    }
    if (!r.cursor) break;
    cursor = r.cursor;
  }
  return out;
}

async function writeMark(id: string, lane: Lane, queued: boolean, body: { providerRequestId: string; origin?: string }) {
  await putPrivateJSON(markPath(id, lane, queued), { id, at: Date.now(), ...body });
}
// Убрать метки задачи (старого и нового вида). keepQueued — оставить метку очереди
async function dropMarks(id: string, opts: { keepQueued?: boolean; onlyQueued?: boolean } = {}) {
  const { items } = await listItems(`pending-index/${id}`, 10).catch(() => ({ items: [] as StoredItem[] }));
  const mine = items.filter((i) => {
    const m = MARK_RE.exec(i.pathname);
    if (!m || m[1] !== id) return false;
    if (opts.keepQueued && m[3] === "q") return false;
    if (opts.onlyQueued && m[3] !== "q") return false;
    return true;
  });
  if (mine.length) await deleteItems(mine).catch(() => {});
}
const dropPendingMark = (id: string) => dropMarks(id);
export const releaseSlot = dropPendingMark;

const genWord = (n: number, kind: Kind) => {
  const a = n % 100, b = n % 10;
  const form = a > 10 && a < 20 ? 2 : b === 1 ? 0 : b >= 2 && b <= 4 ? 1 : 2;
  return (kind === "video" ? ["видеогенерации", "видеогенераций", "видеогенераций"] : ["генерации картинок", "генераций картинок", "генераций картинок"])[form];
};

// Занять слот до списания кредитов: сначала пишем метку, потом считаем чужие. При гонке двух запросов
// каждый увидит метку другого, и лишний откажется сам (в худшем случае откажут оба) — лимит не превышается никогда.
// limit — сколько генераций этого вида пользователь может вести одновременно (по пакету); у владельца лимита нет
export async function reserveSlot(id: string, lane: Lane, limit: number, planName: string): Promise<ActiveMark[]> {
  const p = parseJobId(id);
  if (!p) throw new hf.ProviderError("Некорректный id", 400);
  await writeMark(id, lane, false, { providerRequestId: "" });
  let all: ActiveMark[];
  try { all = await listActive(); } catch (e) { await dropPendingMark(id); throw e; }
  if (!p.uid) return all;
  const now = Date.now();
  const others = all.filter((m) => m.uid === p.uid && m.kind === p.kind && m.id !== id && freshMark(m, now)).length;
  if (others >= limit) {
    await dropPendingMark(id);
    throw new hf.ProviderError(`Лимит пакета ${planName}: не больше ${limit} ${genWord(limit, p.kind)} одновременно, и все слоты заняты. Дождитесь завершения или отмените одну из генераций`, 429);
  }
  return all;
}

// Кому из очереди полосы сейчас можно стартовать. Свободные слоты раздаются по кругу:
// первым идёт тот, у кого меньше задач уже в работе, при равенстве — кто раньше встал в очередь
function startable(all: ActiveMark[], lane: Lane): Set<string> {
  const now = Date.now();
  const running = all.filter((m) => m.lane === lane && !m.queued && freshMark(m, now));
  const free = laneCap(lane) - running.length;
  if (free <= 0) return new Set();
  const runBy = new Map<string, number>();
  for (const m of running) runBy.set(m.uid, (runBy.get(m.uid) ?? 0) + 1);
  const queued = all.filter((m) => m.lane === lane && m.queued).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const seen = new Map<string, number>();
  const ranked = queued.map((m) => {
    const i = seen.get(m.uid) ?? 0;
    seen.set(m.uid, i + 1);
    return { m, key: (runBy.get(m.uid) ?? 0) + i };
  }).sort((a, b) => a.key - b.key || a.m.at - b.m.at);
  return new Set(ranked.slice(0, free).map((x) => x.m.id));
}

// Замок на запуск задачи из очереди: её одновременно могут попробовать стартовать вкладка и фоновая доводка,
// а второй запуск — это вторая оплата провайдеру. Пишем свою отметку и смотрим папку: есть чужая — отступаем
const LOCK_TTL = 180_000;
async function acquireStartLock(id: string): Promise<StoredItem | null> {
  const prefix = `locks/start/${id}/`;
  const name = `${prefix}${Date.now()}-${randomUUID().slice(0, 8)}`;
  await putFile(name, "", "text/plain");
  const { items } = await listItems(prefix, 50);
  const mine = items.find((i) => i.pathname === name);
  const others = items.filter((i) => i.pathname !== name);
  const stale = others.filter((i) => Date.now() - Number(i.pathname.slice(prefix.length).split("-")[0]) >= LOCK_TTL);
  if (stale.length) await deleteItems(stale).catch(() => {});
  if (!mine || others.length > stale.length) {
    if (mine) await deleteItems([mine]).catch(() => {});
    return null;
  }
  return mine;
}

type PollResult = Partial<JobRecord> & { id: string; status: JobStatus };

// Попытка запустить задачу из очереди. Не её очередь или нет слота — остаётся «в очереди»
export async function startQueued(id: string): Promise<PollResult> {
  const files = await findJobFiles(id);
  if (files.done) return (await readJSON<JobRecord>(files.done)) ?? { id, status: "failed", error: "Задача не найдена" };
  if (!files.pending) { await dropPendingMark(id); return { id, status: "failed", error: "Задача не найдена" }; }
  const rec = await readJSON<JobRecord>(files.pending);
  if (!rec) return { id, status: "queued" };
  if (!rec.providerRequestId?.startsWith("wait:")) return rec; // уже запущена
  const waitId = rec.providerRequestId;
  const model = getModel(rec.modelId);
  if (!model) return (await finalize(id, { status: "failed", error: "Модель больше недоступна" })) ?? { id, status: "failed" };
  const lane = laneOf(model);
  const all = await listActive();
  if (!startable(all, lane).has(id)) return { id, status: "queued", providerRequestId: waitId };
  const lock = await acquireStartLock(id);
  if (!lock) return { id, status: "queued", providerRequestId: waitId };
  try {
    // Под замком перечитываем запись: её мог успеть запустить (или отменить) другой запрос
    const f2 = await findJobFiles(id);
    if (f2.done) return (await readJSON<JobRecord>(f2.done)) ?? { id, status: "failed" };
    const cur = f2.pending ? await readJSON<JobRecord>(f2.pending) : null;
    if (!cur) return { id, status: "queued", providerRequestId: waitId };
    if (!cur.providerRequestId?.startsWith("wait:")) return cur;
    const mark = all.find((m) => m.id === id && m.queued);
    const body = mark ? await readPrivateJSON<{ origin?: string }>(mark.item) : null;
    const asked: GenRequest = { modelId: cur.modelId, modeId: cur.modeId, prompt: cur.prompt, params: cur.params, inputs: cur.inputs };
    let started: Awaited<ReturnType<typeof submitAsync>>;
    try {
      started = await submitAsync(cur, resolveRequest(asked), body?.origin || "https://metaframe.ltd");
    } catch (e) {
      const msg = describeNetError(e, "провайдером").message || "Не удалось запустить генерацию";
      return (await finalize(id, { status: "failed", outputs: [], error: msg })) ?? { id, status: "failed", error: msg };
    }
    const next: JobRecord = { ...cur, ...started };
    await putJSON(pendingPath(id), next);
    await writeMark(id, lane, false, { providerRequestId: next.providerRequestId! });
    await dropMarks(id, { onlyQueued: true });
    return next;
  } finally {
    await deleteItems([lock]).catch(() => {});
  }
}

// Отмена задачи, которая ещё ждёт в очереди: провайдеру она не уходила, кредиты возвращаются
export async function cancelQueued(id: string): Promise<void> {
  await finalize(id, { status: "canceled", outputs: [], error: "Отменено" });
}

let lastSweep = 0;
// Фоновая доводка: задачи из очереди запускаем, как только есть слот; задачи старше 2 минут без живого опроса
// из браузера опрашиваем сами (возврат кредитов за неудачные и сохранение результата не зависят от вкладки).
// Запускается и с запросов сайта, и по будильнику воркера хранилища (/api/cron/sweep)
export async function sweepPending(opts: { force?: boolean; budgetMs?: number } = {}): Promise<{ checked: number; finished: number }> {
  const now = Date.now();
  if (!opts.force && now - lastSweep < (Number(process.env.SWEEP_EVERY_MS) || 60_000)) return { checked: 0, finished: 0 };
  lastSweep = now;
  const deadline = now + (opts.budgetMs ?? 20_000);
  const minAge = Number(process.env.SWEEP_MIN_AGE_MS) || 120_000;
  const all = await listActive();
  let checked = 0, finished = 0;
  // Сначала очередь (по порядку постановки), потом остальные
  const queue = [...all.filter((m) => m.queued).sort((a, b) => a.at - b.at), ...all.filter((m) => !m.queued)];
  async function worker() {
    for (let m = queue.shift(); m && Date.now() < deadline; m = queue.shift()) {
      const age = Date.now() - m.at;
      if (!m.queued && age < minAge) continue;
      checked++;
      try {
        if (m.queued) {
          const r = await startQueued(m.id);
          if (TERMINAL.includes(r.status)) finished++;
          continue;
        }
        const files = await findJobFiles(m.id);
        if (!files.pending) { await deleteItems([m.item]).catch(() => {}); finished++; continue; } // уже готова, удалена или не стартовала
        const rec = await readJSON<JobRecord>(files.pending);
        if (!rec?.providerRequestId) continue;
        const r = await pollJob(m.id, rec.providerRequestId);
        if (TERMINAL.includes(r.status)) { await deleteItems([m.item]).catch(() => {}); finished++; }
      } catch (e) {
        console.error("sweepPending:", m.id, (e as Error).message);
        if (age > 3 * 86_400_000) await deleteItems([m.item]).catch(() => {});
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { checked, finished };
}

async function afterDone(rec: JobRecord) {
  await dropPendingMark(rec.id);
  if (!rec.userId) return;
  const mod = await import("./moderation");
  if (rec.credits) {
    // Картинок пришло меньше, чем заказано, — возвращаем долю за недоданные
    let back = 0, note = "";
    if (rec.status !== "completed") { back = rec.credits; note = rec.status; }
    else if (rec.kind === "image") {
      const asked = Math.max(1, Number(rec.params?.count ?? rec.params?.batch_size ?? 1) || 1);
      const got = rec.outputs.length;
      if (got > 0 && got < asked) { back = Math.round((rec.credits * (asked - got) / asked) * 100) / 100; note = `получено ${got} из ${asked}`; }
    }
    if (back > 0) {
      try {
        // Возврат по задаче бывает только один: если его уже сделал параллельный опрос — нарушение тоже уже учтено
        if (!(await mod.refundCredits(rec.userId, rec.id, back, note)) && rec.status !== "completed") return;
      } catch (e) { console.error("refundCredits:", (e as Error).message); }
    }
  }
  if (rec.status === "completed" || rec.status === "canceled") return;
  try { await mod.noteBlocked(rec); }
  catch (e) { console.error("noteBlocked:", (e as Error).message); }
}

// Какой запрос провайдера принадлежит задаче (сверяем, что опрашивают именно её)
export async function storedProviderId(id: string): Promise<string | null> {
  if (!parseJobId(id)) return null;
  const files = await findJobFiles(id);
  const it = files.pending ?? files.done;
  const rec = it ? await readJSON<JobRecord>(it) : null;
  return rec?.providerRequestId ?? null;
}

// Опрос статуса: обращаемся к хранилищу только при завершении, чтобы не тратить операции Blob
export async function pollJob(id: string, providerRequestId: string): Promise<Partial<JobRecord> & { id: string; status: JobStatus }> {
  if (!parseJobId(id)) throw new hf.ProviderError("Некорректный id", 400);
  if (providerRequestId.startsWith("wait:")) return startQueued(id);
  if (providerRequestId.startsWith("mock:")) {
    const started = Number(providerRequestId.slice(5));
    if (Date.now() - started < 8000) return { id, status: Date.now() - started < 3000 ? "queued" : "in_progress" };
    const done = await finalize(id, { status: "completed", outputs: [{ url: withBase("/mock.mp4"), type: "video" }] });
    return done ?? { id, status: "failed", error: "Задача не найдена" };
  }
  if (providerRequestId.startsWith("sync:")) {
    const files = await findJobFiles(id);
    if (files.done) {
      const d = await readJSON<JobRecord>(files.done);
      if (d) return d;
    }
    if (Date.now() - Number(providerRequestId.slice(5)) < SYNC_TIMEOUT_MS) return { id, status: "in_progress" };
    const done = await finalize(id, { status: "failed", error: "Генерация прервалась — попробуйте ещё раз" });
    return done ?? { id, status: "failed", error: "Генерация прервалась" };
  }
  if (providerRequestId.startsWith("omni:")) {
    const iid = providerRequestId.slice(5);
    const os = await omniStatus(iid);
    if (os.status === "in_progress") return { id, status: "in_progress" };
    if (os.status === "completed" && os.video) {
      const buf = os.video.data ? Buffer.from(os.video.data, "base64") : await omniDownload(os.video.uri!);
      const url = await putFile(`out/${id}/0.mp4`, buf, os.video.mimeType || "video/mp4");
      const done = await finalize(id, { status: "completed", outputs: [{ url, type: "video" }] });
      omniDelete(iid).catch(() => {});
      return done ?? { id, status: "completed", outputs: [{ url, type: "video" }] };
    }
    const st3: JobStatus = os.status === "canceled" ? "canceled" : "failed";
    const done = await finalize(id, { status: st3, outputs: [], error: os.error });
    return done ?? { id, status: st3, error: os.error };
  }
  if (providerRequestId.startsWith("ark:")) {
    let as: Awaited<ReturnType<typeof ark.seedanceStatus>>;
    try {
      as = await ark.seedanceStatus(providerRequestId.slice(4));
    } catch (e) {
      // BytePlus не знает такую задачу — без этого карточка висела бы «В очереди» бесконечно
      if ((e as hf.ProviderError).status !== 404) throw e;
      const msg = "Задача не найдена у BytePlus (провайдер её не сохранил) — запустите генерацию заново";
      const done = await finalize(id, { status: "failed", error: msg });
      return done ?? { id, status: "failed", error: msg };
    }
    if (!TERMINAL.includes(as.status)) return { id, status: as.status };
    const outs: JobOutput[] = as.videoUrl ? [{ url: as.videoUrl, type: "video" }] : [];
    const st2: JobStatus = as.status === "completed" && !outs.length ? "failed" : as.status;
    const err2 = st2 === "completed" ? undefined : as.error || (st2 === "canceled" ? "Отменено" : "Генерация не удалась");
    // Сколько BytePlus списал на самом деле: по токенам из ответа, а не по нашей оценке
    let real: number | null = null;
    if (st2 === "completed" && as.tokens) {
      const f = await findJobFiles(id).catch(() => null);
      const rec = f?.pending ? await readJSON<JobRecord>(f.pending).catch(() => null) : null;
      if (rec) real = arkVideoActualUsd(rec.modelId, rec.params ?? {}, (rec.inputs?.video_urls ?? []).some(Boolean), as.tokens);
    }
    const done = await finalize(id, { status: st2, outputs: outs, error: err2, ...(real ? { cost: real } : {}) });
    return done ?? { id, status: st2, outputs: outs, error: err2 };
  }
  if (providerRequestId.startsWith("wan:")) {
    const ws = await wan.wanStatus(providerRequestId.slice(4));
    // UNKNOWN — Alibaba не знает задачу (хранит их 24 часа). Сразу после запуска так бывает, пока задача не дошла
    // до их учёта, поэтому первые 3 минуты ждём; дальше закрываем ошибкой, и кредиты возвращаются
    if (ws.status === "unknown") {
      if (Date.now() - createdAtOf(id) < 180_000) return { id, status: "queued" };
      const msg = "Задача не найдена у Alibaba (провайдер её не сохранил) — запустите генерацию заново";
      const done = await finalize(id, { status: "failed", error: msg });
      return done ?? { id, status: "failed", error: msg };
    }
    if (!TERMINAL.includes(ws.status)) return { id, status: ws.status };
    const outs: JobOutput[] = ws.videoUrl ? [{ url: ws.videoUrl, type: "video" }] : [];
    const st4: JobStatus = ws.status === "completed" && !outs.length ? "failed" : ws.status;
    const err4 = st4 === "completed" ? undefined : ws.error || (st4 === "canceled" ? "Отменено" : "Alibaba не вернул видео");
    // Сколько Alibaba списал на самом деле: по секундам из ответа, а не по нашей оценке
    let real: number | null = null;
    if (st4 === "completed") {
      const f = await findJobFiles(id).catch(() => null);
      const rec = f?.pending ? await readJSON<JobRecord>(f.pending).catch(() => null) : null;
      if (rec) real = wanActualUsd(rec.modelId, rec.params ?? {}, ws);
    }
    const done = await finalize(id, { status: st4, outputs: outs, error: err4, ...(real ? { cost: real } : {}) });
    return done ?? { id, status: st4, outputs: outs, error: err4 };
  }
  let st: hf.HfStatus;
  try {
    st = await hf.getStatus(providerRequestId);
  } catch (e) {
    const pe = e as hf.ProviderError;
    if (pe.status === 404) {
      const done = await finalize(id, { status: "failed", error: "Задача не найдена у провайдера (возможно, истекла)" });
      return done ?? { id, status: "failed", error: pe.message };
    }
    throw e;
  }
  if (!TERMINAL.includes(st.status)) return { id, status: st.status };
  const errText = st.status === "nsfw" ? "Отклонено модерацией (NSFW)" :
    st.status === "canceled" ? "Отменено" : st.status === "failed" ? (st.error || "Генерация не удалась") : undefined;
  const done = await finalize(id, { status: st.status, outputs: st.outputs, error: errText });
  return done ?? { id, status: st.status, outputs: st.outputs, error: errText };
}

export async function cancelJob(providerRequestId: string): Promise<void> {
  if (providerRequestId.startsWith("mock:") || providerRequestId.startsWith("sync:") || providerRequestId.startsWith("wait:")) return;
  if (providerRequestId.startsWith("ark:")) {
    // Задачи уже нет у BytePlus — считаем отменённой, а не ошибкой
    try { await ark.seedanceCancel(providerRequestId.slice(4)); } catch (e) { if ((e as hf.ProviderError).status !== 404) throw e; }
    return;
  }
  if (providerRequestId.startsWith("wan:")) {
    // Alibaba отменяет только задачу, которая ещё ждёт очереди. Запущенную он доведёт и посчитает — отмену не подтверждаем,
    // иначе студия вернула бы кредиты за видео, которое всё равно оплачено
    try { await wan.wanCancel(providerRequestId.slice(4)); } catch (e) {
      const pe = e as hf.ProviderError;
      if (pe.status === 404) return;
      if (/UnsupportedOperation/i.test(pe.message)) throw new hf.ProviderError("HappyWan уже выполняет задачу — на этом этапе Alibaba её не отменяет. Дождитесь результата", 409);
      throw e;
    }
    return;
  }
  if (providerRequestId.startsWith("omni:")) { await omniCancel(providerRequestId.slice(5)); return; }
  await hf.cancel(providerRequestId);
}

// Готовые задачи почти не меняются: кэшируем в памяти функции по пути и размеру файла
// (правка записи меняет размер — тогда читаем заново)
const doneCache = new Map<string, JobRecord>();
async function readJobCached(item: StoredItem): Promise<JobRecord | null> {
  const cacheable = item.pathname.endsWith(".d.json") && item.size !== undefined;
  const key = `${item.pathname}:${item.size}`;
  if (cacheable) {
    const hit = doneCache.get(key);
    if (hit) return hit;
  }
  const rec = await readJSON<JobRecord>(item);
  if (rec && cacheable) {
    if (doneCache.size > 5000) doneCache.delete(doneCache.keys().next().value!);
    doneCache.set(key, rec);
  }
  return rec;
}

export async function listJobs(kind: Kind, cursor?: string, scope = ""): Promise<{ jobs: JobRecord[]; cursor?: string }> {
  const { items, cursor: next } = await listItems(`${scopeRoot(scope)}${kind}/`, 40, cursor);
  const byBase = new Map<string, StoredItem>();
  for (const it of items) {
    const base = it.pathname.replace(/\.(p|d)\.json$/, "");
    const prev = byBase.get(base);
    if (!prev || it.pathname.endsWith(".d.json")) byBase.set(base, it);
  }
  const jobs = (await Promise.all([...byBase.values()].map((i) => readJobCached(i)))).filter(Boolean) as JobRecord[];
  jobs.sort((a, b) => b.createdAt - a.createdAt);
  return { jobs, cursor: next };
}

export async function deleteJob(id: string): Promise<void> {
  if (!parseJobId(id)) throw new hf.ProviderError("Некорректный id", 400);
  const a = await listItems(jobPrefix(id), 10);
  const b = await listItems(`out/${id}/`, 20);
  await deleteItems([...a.items, ...b.items]);
}

// Удаление части результатов задачи (если удаляются все — удаляется задача целиком)
export async function removeOutputs(id: string, indexes?: number[]): Promise<"deleted" | "updated" | "skipped"> {
  if (!parseJobId(id)) throw new hf.ProviderError("Некорректный id", 400);
  const files = await findJobFiles(id);
  if (!files.done) {
    if (files.pending) return "skipped"; // ещё генерируется
    await deleteJob(id);
    return "deleted";
  }
  const rec = await readJSON<JobRecord>(files.done);
  const drop = new Set(indexes ?? []);
  if (!rec || !indexes || !rec.outputs.length || rec.outputs.every((_, i) => drop.has(i))) {
    await deleteJob(id);
    return "deleted";
  }
  const { items } = await listItems(`out/${id}/`, 20);
  const dropUrls = new Set(rec.outputs.filter((_, i) => drop.has(i)).flatMap((o) => [o.url, ...(o.thumb && o.thumb !== "-" ? [o.thumb] : [])]));
  await deleteItems(items.filter((it) => dropUrls.has(it.url)));
  await putJSON(donePath(id), { ...rec, outputs: rec.outputs.filter((_, i) => !drop.has(i)) });
  return "updated";
}
