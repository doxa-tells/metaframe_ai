"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { withBase } from "@/lib/base";
import { thumbOf, type Job } from "@/lib/client";
import { getModel } from "@/lib/models";
import { humanizeError } from "@/lib/errors";
import { Icon } from "./Icon";
import { formatCredits } from "@/lib/credits";
import { PLAN_IDS, PLAN_LIMITS, PLAN_NAMES, planOrDefault, type PlanId } from "@/lib/plans";
import { formatTenge, getPackage, PACKAGES } from "@/lib/packages";

type Status = "pending" | "active" | "frozen" | "banned" | "rejected";
type Hist = { type: string; ref: string; amount: number; at?: number; pathname: string; note?: string };
const LEDGER_LABEL: Record<string, string> = { init: "Перенос баланса", charge: "Генерация", refund: "Возврат", pay: "Оплата", adj: "Корректировка" };
type Warn = { id: string; at: number; reason: string; jobId?: string; ack?: number };
type User = {
  id: string; email: string; name: string; phone: string; country: string; purpose: string; status: Status;
  statusReason?: string; frozenUntil?: number; createdAt: number; createdIp?: string; lastLoginAt?: number; lastIp?: string;
  verifiedAt?: number; verifyNote?: string; consent?: { version: string; at: number; ip?: string };
  warnings: Warn[]; blockedTotal: number; blockedDay?: number; dailyLimit?: number; creditLimit?: number; note?: string; souls?: string[];
  credits?: number; payClaim?: { pkg: string; credits: number; price: number; at: number };
  plan?: PlanId; emailVerified?: number | false; googleSub?: string;
};
type Entry = { id: string; at: number; actor: string; action: string; userId?: string; email?: string; jobId?: string; reason?: string; meta?: Record<string, unknown> };

const STATUS: Record<Status, string> = { pending: "На проверке", active: "Активен", frozen: "Заморожен", banned: "Заблокирован", rejected: "Отклонён" };
const ACTION: Record<string, string> = {
  register: "Регистрация", verify: "Личность подтверждена", reject: "Заявка отклонена", warn: "Предупреждение", freeze: "Заморозка",
  unfreeze: "Разморозка", ban: "Блокировка", unban: "Разблокировка", takedown: "Снята генерация", auto_flag: "Модерация провайдера",
  auto_freeze: "Автозаморозка", limit: "Лимит", note: "Заметка", login_blocked: "Вход при бане", password: "Пароль",
  credit: "Кредиты", payment_claim: "Заявка на оплату", plan: "Пакет", maintenance: "Техработы",
};
const FILTERS: { id: string; label: string; match: (u: User) => boolean }[] = [
  { id: "pending", label: "На проверке", match: (u) => u.status === "pending" },
  { id: "paid", label: "Ждут кредиты", match: (u) => Boolean(u.payClaim) },
  { id: "flagged", label: "С нарушениями", match: (u) => (u.blockedDay ?? 0) > 0 || u.status === "frozen" },
  { id: "active", label: "Активные", match: (u) => u.status === "active" },
  { id: "blocked", label: "Заблокированные", match: (u) => u.status === "banned" || u.status === "rejected" },
  { id: "all", label: "Все", match: () => true },
];

const dt = (t?: number) => (t ? new Date(t).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(withBase(path), { cache: "no-store", ...init, headers: init?.body ? { "Content-Type": "application/json" } : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as { error?: string }).error ?? `Ошибка ${r.status}`);
  return d as T;
}

type Maint = { on: boolean; message: string; since?: number; defaultMessage: string };

// Техработы: студия закрыта для всех, кроме владельца (переезд на новый сервер)
function MaintenanceBox({ value, onChange }: { value: Maint | null; onChange: (m: Maint) => void }) {
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!value) return <div className="muted small pad">Загружаю…</div>;
  const message = text ?? value.message;
  async function save(on: boolean) {
    if (on && !value!.on && !confirm("Закрыть студию для всех пользователей? Войти сможет только владелец.")) return;
    setBusy(true); setErr(null);
    try {
      onChange(await call<Maint>("/api/admin/maintenance", { method: "POST", body: JSON.stringify({ on, message }) }));
      setText(null);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <div className="pad" style={{ maxWidth: 640, display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="row gap8">
        <h2 style={{ margin: 0 }}>Технические работы</h2>
        <span className={`st st-${value.on ? "frozen" : "active"}`}>{value.on ? `Включены с ${dt(value.since)}` : "Выключены"}</span>
      </div>
      <div className="muted small">
        Пока режим включён, пользователи видят экран с текстом ниже, вход и регистрация закрыты, API отвечает 503.
        Владелец работает как обычно. Уже запущенные генерации доводятся до конца, кредиты за неудачные возвращаются.
        Изменение доходит до всех копий сервера за 10 секунд.
      </div>
      <label className="small muted">Текст для пользователей</label>
      <textarea rows={4} value={message} maxLength={500} onChange={(e) => setText(e.target.value)} />
      <div className="row gap8">
        <button className="btn small" disabled={busy} onClick={() => setText(value.defaultMessage)}>Текст по умолчанию</button>
        {value.on && <button className="btn small" disabled={busy || text === null} onClick={() => save(true)}>Сохранить текст</button>}
      </div>
      {err && <div className="banner warn">{err}</div>}
      <div>
        {value.on
          ? <button className="btn accent" disabled={busy} onClick={() => save(false)}>Выключить техработы — открыть студию</button>
          : <button className="btn danger" disabled={busy} onClick={() => save(true)}>Включить техработы — закрыть студию</button>}
      </div>
    </div>
  );
}

export function AdminPanel() {
  const [tab, setTab] = useState<"users" | "log" | "maintenance">("users");
  const [users, setUsers] = useState<User[] | null>(null);
  const [filter, setFilter] = useState("pending");
  const [search, setSearch] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [lookup, setLookup] = useState("");
  const [focusJob, setFocusJob] = useState<string | null>(null);
  const [maint, setMaint] = useState<Maint | null>(null);
  useEffect(() => { call<Maint>("/api/admin/maintenance").then(setMaint).catch(() => {}); }, []);

  const loadUsers = useCallback(async (fresh = false) => {
    try {
      const d = await call<{ users: User[] }>(`/api/admin/users${fresh ? "?fresh=1" : ""}`);
      setUsers(d.users);
    } catch (e) { setErr((e as Error).message); }
  }, []);
  useEffect(() => { loadUsers(true); }, [loadUsers]);

  // Первый раз открываем раздел с заявками, если они есть, иначе — всех
  const [autoFilter, setAutoFilter] = useState(true);
  useEffect(() => {
    if (!users || !autoFilter) return;
    setAutoFilter(false);
    if (!users.some((u) => u.status === "pending")) setFilter(users.some((u) => u.payClaim) ? "paid" : "all");
  }, [users, autoFilter]);

  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.id, (users ?? []).filter(f.match).length])), [users]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const f = FILTERS.find((x) => x.id === filter) ?? FILTERS[FILTERS.length - 1];
    return (users ?? []).filter((u) => (q ? `${u.name} ${u.email} ${u.phone} ${u.id}`.toLowerCase().includes(q) : f.match(u)));
  }, [users, filter, search]);

  async function doLookup(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      const d = await call<{ uid?: string | null; jobId?: string; owner?: boolean }>(`/api/admin/lookup?q=${encodeURIComponent(lookup.trim())}`);
      if (d.owner) { setErr("Это ваша собственная генерация"); return; }
      if (d.uid) { setTab("users"); setSel(d.uid); setFocusJob(d.jobId ?? null); }
    } catch (e2) { setErr((e2 as Error).message); }
  }

  const onChanged = (u: User) => setUsers((list) => (list ?? []).map((x) => (x.id === u.id ? { ...u, blockedDay: x.blockedDay } : x)));

  return (
    <div className="admin">
      <div className="admin-top">
        <div className="seg">
          <button className={tab === "users" ? "on" : ""} onClick={() => setTab("users")}>Пользователи{counts.pending + counts.paid ? <span className="badge">{counts.pending + counts.paid}</span> : null}</button>
          <button className={tab === "log" ? "on" : ""} onClick={() => setTab("log")}>Журнал модерации</button>
          <button className={tab === "maintenance" ? "on" : ""} onClick={() => setTab("maintenance")}>Техработы{maint?.on ? <span className="badge">вкл</span> : null}</button>
        </div>
        <form className="admin-lookup" onSubmit={doLookup}>
          <input type="text" placeholder="Почта, id или ссылка на генерацию" value={lookup} onChange={(e) => setLookup(e.target.value)} />
          <button className="btn small" disabled={!lookup.trim()}>Найти</button>
        </form>
      </div>
      {err && <div className="banner warn admin-err" onClick={() => setErr(null)}>{err}</div>}

      {tab === "maintenance" ? (
        <MaintenanceBox value={maint} onChange={setMaint} />
      ) : tab === "log" ? (
        <LogList onOpenUser={(uid) => { setTab("users"); setSel(uid); }} />
      ) : (
        <div className={`admin-body ${sel ? "has-sel" : ""}`}>
          <aside className="admin-list">
            <div className="admin-filters">
              {FILTERS.map((f) => (
                <button key={f.id} className={`chip ${filter === f.id && !search ? "on" : ""}`} onClick={() => { setFilter(f.id); setSearch(""); }}>
                  {f.label} <span className="muted">{counts[f.id] ?? 0}</span>
                </button>
              ))}
            </div>
            <input type="text" placeholder="Поиск по имени, почте, телефону" value={search} onChange={(e) => setSearch(e.target.value)} />
            {!users && <div className="muted small pad">Загружаю…</div>}
            {users && !shown.length && <div className="muted small pad">Никого нет</div>}
            {shown.map((u) => (
              <button key={u.id} className={`admin-user ${sel === u.id ? "on" : ""}`} onClick={() => { setSel(u.id); setFocusJob(null); }}>
                <div className="row between gap8"><b className="ellipsis">{u.name}</b><span className={`st st-${u.status}`}>{STATUS[u.status]}</span></div>
                <div className="row between gap8 small muted"><span className="ellipsis">{u.email}</span><span>{dt(u.createdAt).slice(0, 8)}</span></div>
                {u.emailVerified === false && <div className="small flag">Почта не подтверждена</div>}
                {u.payClaim && <div className="small paid">Оплатил {formatTenge(u.payClaim.price)} — ждёт {formatCredits(u.payClaim.credits)} кредитов</div>}
                {(u.blockedDay ?? 0) > 0 && <div className="small flag">Модерация за сутки: {u.blockedDay}</div>}
              </button>
            ))}
          </aside>
          <section className="admin-detail">
            {sel ? <UserDetail key={sel} uid={sel} focusJob={focusJob} onChanged={onChanged} onClose={() => setSel(null)} /> : <div className="muted pad">Выберите пользователя слева</div>}
          </section>
        </div>
      )}
    </div>
  );
}

function UserDetail({ uid, focusJob, onChanged, onClose }: { uid: string; focusJob: string | null; onChanged: (u: User) => void; onClose: () => void }) {
  const [u, setU] = useState<User | null>(null);
  const [limit, setLimit] = useState<number | null>(null);
  const [spent, setSpent] = useState<number | null>(null);
  const [spentUsd, setSpentUsd] = useState<number | null>(null);
  const [history, setHistory] = useState<Hist[]>([]);
  const [receipt, setReceipt] = useState("");
  const [reason, setReason] = useState("");
  const [days, setDays] = useState("7");
  const [limitIn, setLimitIn] = useState("");
  const [creditIn, setCreditIn] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [logRev, setLogRev] = useState(0);

  useEffect(() => {
    call<{ user: User; limit: number; spent: number; spentUsd: number; history: Hist[] }>(`/api/admin/users/${uid}`)
      .then((d) => { setU(d.user); setLimit(d.limit); setSpent(d.spent); setSpentUsd(d.spentUsd); setHistory(d.history ?? []); setLimitIn(d.user.creditLimit !== undefined ? String(d.user.creditLimit) : ""); })
      .catch((e) => setMsg((e as Error).message));
  }, [uid, logRev]);

  async function act(action: string, extra: Record<string, unknown> = {}, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true); setMsg(null);
    try {
      const d = await call<{ user: User; limit: number }>(`/api/admin/users/${uid}`, { method: "POST", body: JSON.stringify({ action, reason, ...extra }) });
      setU(d.user); setLimit(d.limit); onChanged(d.user);
      if (action !== "limit" && action !== "credit" && action !== "plan") setReason("");
      if (action === "credit") { setCreditIn(""); setReceipt(""); }
      setMsg("Сохранено");
      setLogRev((r) => r + 1);
    } catch (e) { setMsg((e as Error).message); }
    setBusy(false);
  }

  if (!u) return <div className="muted pad">{msg ?? "Загружаю…"}</div>;
  const st = u.status;
  const reasonHint = st === "pending" ? "Как подтверждена личность (созвон, документ…) или причина отказа" : "Причина — пользователь её увидит (для предупреждения, заморозки, бана)";

  return (
    <div className="ud">
      <div className="ud-head">
        <button className="iconbtn ud-back" onClick={onClose} title="К списку"><Icon name="back" /></button>
        <div className="grow">
          <div className="row gap8"><h2>{u.name}</h2><span className={`st st-${st}`}>{STATUS[st]}</span></div>
          <div className="muted small">{u.id}</div>
        </div>
      </div>

      <div className="ud-grid">
        <div><span>Почта</span><a href={`mailto:${u.email}`}>{u.email}</a>{u.emailVerified === false ? <span className="flag"> · не подтверждена</span> : u.emailVerified ? " · подтверждена" : ""}{u.googleSub ? " · вход через Google" : ""}</div>
        <div><span>Телефон</span><a href={`tel:${u.phone.replace(/[^\d+]/g, "")}`}>{u.phone}</a></div>
        <div><span>Страна</span>{u.country}</div>
        <div><span>Регистрация</span>{dt(u.createdAt)} · {u.createdIp ?? "IP ?"}</div>
        <div><span>Последний вход</span>{dt(u.lastLoginAt)}{u.lastIp ? ` · ${u.lastIp}` : ""}</div>
        <div><span>Согласие с правилами</span>{u.consent ? `${u.consent.version}, ${dt(u.consent.at)}` : "—"}</div>
        <div><span>Личность подтверждена</span>{u.verifiedAt ? `${dt(u.verifiedAt)}${u.verifyNote ? ` — ${u.verifyNote}` : ""}` : "нет"}</div>
        <div><span>Кредиты</span><b>{formatCredits(u.credits ?? 0)}</b></div>
        <div>
          <span>Пакет (лимиты)</span>
          <select value={planOrDefault(u.plan)} disabled={busy} title="Меняется сам при начислении пакета; здесь можно поправить вручную"
            onChange={(e) => act("plan", { plan: e.target.value }, `Перевести на пакет ${PLAN_NAMES[e.target.value as PlanId]}?`)}>
            {PLAN_IDS.map((p) => <option key={p} value={p}>{PLAN_NAMES[p]}</option>)}
          </select>
          {` · одновременно ${PLAN_LIMITS[planOrDefault(u.plan)].video} видео и ${PLAN_LIMITS[planOrDefault(u.plan)].image} картинок`}
        </div>
        <div><span>Списано за 24 ч</span>{formatCredits(spent ?? 0)} из лимита {limit ?? "?"} кр. · себестоимость ${(spentUsd ?? 0).toFixed(2)}</div>
        <div><span>Модерация провайдеров</span>{u.blockedTotal} всего · {u.blockedDay ?? 0} за сутки</div>
        {u.statusReason && <div className="wide"><span>Причина статуса</span>{u.statusReason}{u.frozenUntil ? ` (до ${dt(u.frozenUntil)})` : ""}</div>}
        {u.purpose && <div className="wide"><span>Цель</span>{u.purpose}</div>}
        {u.note && <div className="wide"><span>Заметка</span>{u.note}</div>}
      </div>

      <div className="ud-credits">
        {u.payClaim && (
          <div className="ud-claim small">
            <b>Заявка на оплату:</b> пакет {getPackage(u.payClaim.pkg)?.name ?? u.payClaim.pkg} — {formatCredits(u.payClaim.credits)} кредитов за {formatTenge(u.payClaim.price)}, {dt(u.payClaim.at)}. Проверьте перевод в Kaspi и чек в WhatsApp.
          </div>
        )}
        <div className="ud-btns">
          <input className="ud-receipt" placeholder="№ чека Kaspi" value={receipt} onChange={(e) => setReceipt(e.target.value)} title="Один чек нельзя учесть дважды" />
          <span className="small muted">Начислить:</span>
          {PACKAGES.map((p) => (
            <button key={p.id} className={`btn small ${u.payClaim?.pkg === p.id ? "accent" : ""}`} disabled={busy}
              onClick={() => act("credit", { amount: p.credits, receipt: receipt.trim() || undefined, reason: `Kaspi: пакет ${p.name}, ${formatTenge(p.price)}` }, `Начислить ${p.credits} кредитов (пакет ${p.name}, ${formatTenge(p.price)})${receipt.trim() ? ` по чеку ${receipt.trim()}` : " без номера чека"}?`)}>
              +{formatCredits(p.credits)} · {p.name}
            </button>
          ))}
          <input type="number" step={1} placeholder="другое (±)" value={creditIn} onChange={(e) => setCreditIn(e.target.value)} />
          <button className="btn small" disabled={busy || !Number(creditIn)} onClick={() => act("credit", { amount: Number(creditIn), receipt: Number(creditIn) > 0 && receipt.trim() ? receipt.trim() : undefined, reason: reason.trim() || "Ручная корректировка" }, `${Number(creditIn) > 0 ? "Начислить" : "Списать"} ${Math.abs(Number(creditIn))} кредитов?`)}>Применить</button>
        </div>
      </div>

      {history.length > 0 && (
        <details className="ud-block ud-ledger">
          <summary>Движение кредитов ({history.length})</summary>
          {history.map((h) => (
            <div key={h.pathname} className="ud-ledger-row small">
              <span className="muted">{h.at ? dt(h.at) : "—"}</span>
              <span>{LEDGER_LABEL[h.type] ?? h.type}{h.type === "pay" ? ` · чек ${h.ref.replace(/^\d{13}-/, "")}` : h.type === "charge" || h.type === "refund" ? ` · ${h.ref.split("_").slice(0, 3).join("_")}` : ""}{h.note ? ` — ${h.note}` : ""}</span>
              <b className={h.amount < 0 ? "neg" : "pos"}>{h.amount > 0 ? "+" : ""}{formatCredits(h.amount)}</b>
            </div>
          ))}
        </details>
      )}

      <div className="ud-actions">
        <textarea rows={2} placeholder={reasonHint} value={reason} onChange={(e) => setReason(e.target.value)} />
        <div className="ud-btns">
          {(st === "pending" || st === "rejected") && <button className="btn accent small" disabled={busy} onClick={() => act("verify")}>Подтвердить личность</button>}
          {st === "pending" && <button className="btn small" disabled={busy || !reason.trim()} onClick={() => act("reject")}>Отклонить</button>}
          {(st === "active" || st === "frozen") && <button className="btn small" disabled={busy || !reason.trim()} onClick={() => act("warn")}>Предупредить</button>}
          {st === "active" && (
            <span className="ud-freeze">
              <select value={days} onChange={(e) => setDays(e.target.value)}>
                <option value="1">1 день</option><option value="3">3 дня</option><option value="7">7 дней</option><option value="30">30 дней</option><option value="0">бессрочно</option>
              </select>
              <button className="btn small" disabled={busy || !reason.trim()} onClick={() => act("freeze", { days: Number(days) })}>Заморозить</button>
            </span>
          )}
          {st === "frozen" && <button className="btn small" disabled={busy} onClick={() => act("unfreeze")}>Разморозить</button>}
          {st !== "banned" && <button className="btn danger small" disabled={busy || !reason.trim()} onClick={() => act("ban", {}, `Заблокировать ${u.name}? Все его сессии сразу закроются.`)}>Заблокировать</button>}
          {st === "banned" && <button className="btn small" disabled={busy} onClick={() => act("unban")}>Разблокировать</button>}
          <button className="btn small" disabled={busy || !reason.trim()} onClick={() => act("note")} title="Сохранить текст как заметку (пользователь не видит)">Заметка</button>
        </div>
        <div className="ud-limit">
          <span className="small muted">Лимит кредитов в сутки</span>
          <input type="number" min={0} step={1} placeholder={`по умолчанию ${limit ?? ""}`} value={limitIn} onChange={(e) => setLimitIn(e.target.value)} />
          <button className="btn small" disabled={busy} onClick={() => act("limit", { limit: limitIn.trim() === "" ? null : Number(limitIn) })}>Сохранить</button>
        </div>
        {msg && <div className="small muted">{msg}</div>}
      </div>

      {u.warnings.length > 0 && (
        <div className="ud-block">
          <h3>Предупреждения</h3>
          {[...u.warnings].reverse().map((w) => (
            <div key={w.id} className="ud-warn small"><b>{dt(w.at)}</b> {w.reason} <span className="muted">{w.ack ? `· прочитано ${dt(w.ack)}` : "· не прочитано"}</span></div>
          ))}
        </div>
      )}

      <UserJobs uid={uid} focusJob={focusJob} reason={reason} onTakedown={() => setLogRev((r) => r + 1)} />

      <div className="ud-block">
        <h3>История</h3>
        <LogList uid={uid} rev={logRev} compact />
      </div>
    </div>
  );
}

function UserJobs({ uid, focusJob, reason, onTakedown }: { uid: string; focusJob: string | null; reason: string; onTakedown: () => void }) {
  const [kind, setKind] = useState<"image" | "video">(focusJob?.startsWith("video_") ? "video" : "image");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [warn, setWarn] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async (k: "image" | "video", c?: string) => {
    setLoading(true);
    try {
      const d = await call<{ jobs: Job[]; cursor?: string }>(`/api/admin/jobs?uid=${uid}&kind=${k}${c ? `&cursor=${encodeURIComponent(c)}` : ""}`);
      setJobs((prev) => (c ? [...prev, ...d.jobs] : d.jobs));
      setCursor(d.cursor);
    } catch (e) { setErr((e as Error).message); }
    setLoading(false);
  }, [uid]);
  useEffect(() => { load(kind); }, [kind, load]);

  async function takedown(j: Job) {
    if (!reason.trim()) { setErr("Сначала напишите причину в поле выше"); return; }
    if (!window.confirm(`Снять генерацию? Результаты удалятся у пользователя${warn ? ", он получит предупреждение" : ""}.`)) return;
    setErr(null);
    try {
      await call(`/api/admin/takedown`, { method: "POST", body: JSON.stringify({ id: j.id, reason, warn }) });
      setJobs((list) => list.filter((x) => x.id !== j.id));
      onTakedown();
    } catch (e) { setErr((e as Error).message); }
  }

  return (
    <div className="ud-block">
      <div className="row between gap8">
        <h3>Генерации</h3>
        <div className="row gap8">
          <label className="small row gap4"><input type="checkbox" checked={warn} onChange={(e) => setWarn(e.target.checked)} /> при снятии — предупреждение</label>
          <div className="seg small">
            <button className={kind === "image" ? "on" : ""} onClick={() => setKind("image")}>Фото</button>
            <button className={kind === "video" ? "on" : ""} onClick={() => setKind("video")}>Видео</button>
          </div>
        </div>
      </div>
      {err && <div className="err small">{err}</div>}
      <div className="ud-jobs">
        {jobs.map((j) => {
          const o = j.outputs[0];
          const bad = j.status !== "completed" && j.status !== "queued" && j.status !== "in_progress";
          const h = bad ? humanizeError(j.status, j.error) : null;
          return (
            <div key={j.id} className={`ud-job ${focusJob === j.id ? "focus" : ""}`}>
              <div className="ud-job-media">
                {o ? (o.type === "video" ? <video src={o.url} muted playsInline preload="metadata" controls /> : <a href={o.url} target="_blank" rel="noreferrer"><img src={thumbOf(o)} alt="" loading="lazy" /></a>)
                  : <div className={`ud-job-empty ${h?.kind === "censor" || h?.kind === "copyright" ? "censor" : ""}`}>{h ? h.title : "…"}</div>}
                {j.outputs.length > 1 && <span className="ud-count">{j.outputs.length}</span>}
              </div>
              <div className="ud-job-meta small">
                <div className="row between gap4"><b className="ellipsis">{getModel(j.modelId)?.name ?? j.modelId}</b><span className="muted">{dt(j.createdAt)}</span></div>
                <div className="ud-prompt" title={j.prompt}>{j.prompt || <span className="muted">без промпта</span>}</div>
                {Object.values(j.inputs ?? {}).flat().filter(Boolean).length > 0 && (
                  <div className="ud-refs">
                    {Object.values(j.inputs).flat().filter(Boolean).slice(0, 6).map((r) => <a key={r} href={r} target="_blank" rel="noreferrer">реф</a>)}
                  </div>
                )}
                <div className="row between gap4">
                  <span className="muted">{j.credits ? `${formatCredits(j.credits)} кр. · ` : ""}${Number(j.cost || 0).toFixed(2)}{j.ip ? ` · ${j.ip}` : ""}</span>
                  <button className="btn danger tiny" onClick={() => takedown(j)}>Снять</button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {!loading && !jobs.length && <div className="muted small">Пока ничего</div>}
      {cursor && <button className="btn small" disabled={loading} onClick={() => load(kind, cursor)}>{loading ? "Загружаю…" : "Ещё"}</button>}
    </div>
  );
}

function LogList({ uid, rev = 0, compact, onOpenUser }: { uid?: string; rev?: number; compact?: boolean; onOpenUser?: (uid: string) => void }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const load = useCallback(async (c?: string) => {
    setLoading(true);
    try {
      const d = await call<{ entries: Entry[]; cursor?: string }>(`/api/admin/log?${uid ? `uid=${uid}&` : ""}${c ? `cursor=${encodeURIComponent(c)}` : ""}`);
      setEntries((prev) => (c ? [...prev, ...d.entries] : d.entries));
      setCursor(d.cursor);
    } catch { /* пусто */ }
    setLoading(false);
  }, [uid]);
  useEffect(() => { load(); }, [load, rev]);

  return (
    <div className={`modlog ${compact ? "compact" : ""}`}>
      {entries.map((e) => (
        <div key={e.id} className={`ml-row ml-${e.action}`}>
          <span className="ml-at">{dt(e.at)}</span>
          <span className="ml-act">{ACTION[e.action] ?? e.action}<span className="muted"> · {e.actor === "admin" ? "владелец" : e.actor === "system" ? "система" : "пользователь"}</span></span>
          {!compact && (e.email || e.userId) && <button className="linkbtn ml-user" onClick={() => e.userId && onOpenUser?.(e.userId)}>{e.email ?? e.userId}</button>}
          <span className="ml-reason">
            {e.reason}
            {e.jobId && <span className="muted"> · {e.jobId}</span>}
            {typeof e.meta?.prompt === "string" && e.meta.prompt && <span className="muted"> · «{String(e.meta.prompt).slice(0, 120)}»</span>}
          </span>
        </div>
      ))}
      {!loading && !entries.length && <div className="muted small">Записей нет</div>}
      {cursor && <button className="btn small" disabled={loading} onClick={() => load(cursor)}>{loading ? "Загружаю…" : "Ещё"}</button>}
    </div>
  );
}
