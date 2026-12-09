"use client";
import { useEffect, useRef, useState } from "react";
import type { InputSpec, ModeSpec, ModelSpec, ParamSpec } from "@/lib/models";
import { billsRefVideo, formatUsd, REF_VIDEO_SEC, SRC_DURATION } from "@/lib/models";
import { listPresetsApi, precheckApi, type Preset } from "@/lib/client";
import { useApp } from "./AppContext";
import { Icon } from "./Icon";
import { OptionList, PillPopover } from "./Popover";
import { MediaThumb } from "./MediaInput";
import { useRefViewer } from "./RefViewer";
import { useUploader } from "./useUploader";
import { PromptsButton } from "./PromptsButton";
import { emblemFor, emblemWhiteFor, heroFor, modeIcon } from "@/lib/brand";

type Props = {
  models: ModelSpec[];
  model: ModelSpec;
  mode: ModeSpec;
  prompt: string;
  params: Record<string, unknown>;
  inputs: Record<string, string[]>;
  cost: number;
  priceText?: string;
  validation: string | null;
  error: string | null;
  missingKey: string | null;
  onModel: (id: string) => void;
  onMode: (id: string) => void;
  onPrompt: (v: string) => void;
  onParam: (k: string, v: unknown) => void;
  onInput: (k: string, v: string[]) => void;
  onSubmit: () => void;
};

const KIND_ICON: Record<string, string> = { image: "image", video: "video", audio: "sound" };

// Через сколько объясняем, почему предпроверка референса у BytePlus затянулась (сама проверка продолжается)
const CHECK_SLOW_MS = 60_000;

export function VideoPanel(p: Props) {
  const { sendToChat } = useApp();
  const up = useUploader(p.mode, p.inputs, p.onInput);
  const refViewer = useRefViewer();
  const refList = () => p.mode.inputs.flatMap((s) => valueOf(s).map((u, i) => ({
    key: s.key, url: u, kind: s.kind, label: s.max === 1 ? s.label : `${s.label.split(" (")[0]} ${i + 1}`,
  })));
  const openRef = (key: string, url: string) => { const all = refList(); refViewer.show(all, Math.max(0, all.findIndex((r) => r.url === url && r.key === key))); };

  // Seedance: каждый реф проверяем заранее на модерацию BytePlus (реальные лица, копирайт).
  // Не прошедший — сразу убираем с понятным объяснением, а не после генерации.
  const needsPrecheck = p.model.provider === "byteplus" && p.model.kind === "video";
  const [checks, setChecks] = useState<Record<string, "checking" | "ok" | "skip">>({});
  const [retryTick, setRetryTick] = useState(0);
  const [rejected, setRejected] = useState<string | null>(null);
  const [checkInfo, setCheckInfo] = useState<string | null>(null);
  const checksRef = useRef(checks);
  checksRef.current = checks;
  // Когда начали проверять каждый реф — чтобы объяснить задержку, если проверка затянулась
  const checkStart = useRef<Record<string, number>>({});
  const inputsRef = useRef(p.inputs);
  inputsRef.current = p.inputs;
  const onInputRef = useRef(p.onInput);
  onInputRef.current = p.onInput;
  const toCheck = needsPrecheck
    ? p.mode.inputs.filter((s) => s.kind === "image" || s.kind === "video").flatMap((s) => up.valueOf(s).map((u) => ({ key: s.key, url: u, kind: s.kind as "image" | "video" })))
    : [];
  const checkSig = toCheck.map((x) => x.url).join("|");
  useEffect(() => {
    for (const it of toCheck) {
      if (checksRef.current[it.url]) continue;
      setChecks((c) => ({ ...c, [it.url]: "checking" }));
      checkStart.current[it.url] ??= Date.now();
      precheckApi(p.model.id, it.url, it.kind).then((r) => {
        // Проверку не пропускаем: запуск открывается только с настоящим вердиктом BytePlus.
        // Если она затянулась, честно говорим почему — новые референсы BytePlus принимает по три в минуту, очередь общая
        if (r.retryAfter && r.reason) setCheckInfo(r.reason);
        else if (r.retryAfter && Date.now() - checkStart.current[it.url] > CHECK_SLOW_MS) {
          setCheckInfo("Проверка идёт дольше обычного: BytePlus принимает три новых референса в минуту, очередь общая. Запуск откроется, как только придёт ответ");
        }
        if (r.retryAfter) {
          // BytePlus просит подождать (лимит запросов) — проверим этот реф ещё раз чуть позже
          setTimeout(() => { setChecks((c) => { const n = { ...c }; delete n[it.url]; return n; }); setRetryTick((x) => x + 1); }, r.retryAfter * 1000);
          return;
        }
        if (r.ok) {
          setChecks((c) => ({ ...c, [it.url]: r.skipped ? "skip" : "ok" }));
          if (r.skipped && r.skipReason) setCheckInfo(r.skipReason);
          return;
        }
        setChecks((c) => { const n = { ...c }; delete n[it.url]; return n; });
        const cur = inputsRef.current[it.key] ?? [];
        if (cur.includes(it.url)) onInputRef.current(it.key, cur.filter((u) => u !== it.url));
        setRejected(`Референс убран. ${r.reason ?? "BytePlus не пропустил его для Seedance"}`);
      }).catch((e: Error) => {
        // Сбой проверки — не повод открывать запуск: индикатор остаётся, причина видна, через 15 с пробуем снова
        setCheckInfo(`Проверка референса пока не прошла (${e.message}) — повторяю автоматически, запуск откроется после ответа BytePlus`);
        setTimeout(() => { setChecks((c) => { const n = { ...c }; delete n[it.url]; return n; }); setRetryTick((x) => x + 1); }, 15_000);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkSig, p.model.id, retryTick]);
  const checkingNow = toCheck.some((x) => checks[x.url] === "checking");
  const badge = (url: string) => !needsPrecheck ? null
    : checks[url] === "checking" ? <span className="pc-badge checking" title="Проверяю, пропустит ли Seedance"><span className="spinner" /></span>
    : checks[url] === "ok" ? <span className="pc-badge ok" title="Проверено BytePlus: Seedance примет этот референс"><Icon name="check" size={10} /></span>
    : checks[url] === "skip" ? <span className="pc-badge skip" title="Заранее не проверен: Seedance проверит этот референс при запуске"><Icon name="info" size={10} /></span>
    : null;
  const { valueOf } = up;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);

  const singles = p.mode.inputs.filter((s) => s.max === 1);
  const multis = p.mode.inputs.filter((s) => s.max > 1);
  const tabs = p.model.modes.filter((m) => !m.hidden);

  // Подстановка ссылок на референсы в промпт — в синтаксисе конкретной модели
  const refTokens: { token: string; label: string }[] = [];
  const tokenOf = p.mode.refToken;
  if (tokenOf) for (const s of multis) {
    valueOf(s).forEach((_, i) => {
      const n = i + 1;
      refTokens.push({ token: tokenOf(s.kind, n), label: `${s.kind === "image" ? "Изображение" : s.kind === "video" ? "Видео" : "Аудио"} ${n}` });
    });
  }
  function insertToken(t: string) {
    const ta = taRef.current;
    const pos = ta?.selectionStart ?? p.prompt.length;
    const next = p.prompt.slice(0, pos) + (pos && !/\s$/.test(p.prompt.slice(0, pos)) ? " " : "") + t + " " + p.prompt.slice(pos);
    p.onPrompt(next);
    setTimeout(() => ta?.focus(), 0);
  }

  // Длительность видео-исходника — для оценки цены и проверки минимальной длины
  const srcUrl = p.mode.source ? (p.inputs.video_url ?? [])[0] : undefined;
  const srcDur = Number(p.params[SRC_DURATION]) || 0;
  const onParamRef = useRef(p.onParam);
  onParamRef.current = p.onParam;
  useEffect(() => {
    if (!p.mode.source) return;
    if (!srcUrl) { if (srcDur) onParamRef.current(SRC_DURATION, null); return; }
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    const done = () => { if (Number.isFinite(v.duration) && v.duration > 0) onParamRef.current(SRC_DURATION, Math.round(v.duration * 10) / 10); };
    v.addEventListener("loadedmetadata", done);
    v.src = srcUrl;
    return () => { v.removeEventListener("loadedmetadata", done); v.removeAttribute("src"); v.load(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [srcUrl, p.mode.source]);

  // Seedance (BytePlus) и HappyWan (Alibaba) берут деньги и за секунды видео-референсов: считаем их сумму,
  // чтобы цена на кнопке была настоящей. Сервер при запуске пересчитывает её сам
  const billsRef = billsRefVideo(p.model);
  const refMax = p.model.provider === "alibaba" ? 45 : 30;
  const refVideoUrls = billsRef ? (p.inputs.video_urls ?? []).filter(Boolean) : [];
  const refVideoSig = refVideoUrls.join("|");
  const refVideoSec = Number(p.params[REF_VIDEO_SEC]) || 0;
  useEffect(() => {
    if (!billsRef) return;
    if (!refVideoUrls.length) { if (refVideoSec) onParamRef.current(REF_VIDEO_SEC, null); return; }
    let off = false;
    const els = refVideoUrls.map((u) => new Promise<number>((resolve) => {
      const v = document.createElement("video");
      v.preload = "metadata";
      v.muted = true;
      // Длину не узнали — считаем по пределу одного референса, как сервер
      const fin = (n: number) => { resolve(n); v.removeAttribute("src"); v.load(); };
      v.addEventListener("loadedmetadata", () => fin(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : refMax), { once: true });
      v.addEventListener("error", () => fin(refMax), { once: true });
      v.src = u;
    }));
    Promise.all(els).then((list) => {
      if (off) return;
      const sum = Math.ceil(list.reduce((a, x) => a + x, 0) * 10) / 10;
      if (sum !== refVideoSec) onParamRef.current(REF_VIDEO_SEC, sum);
    });
    return () => { off = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refVideoSig, billsRef, p.model.id, p.mode.id]);

  // Каталог стилей (Genjutsu Restyle)
  const presetSpec = p.mode.params.find((x) => x.type === "preset");
  const presetPath = presetSpec?.type === "preset" ? presetSpec.presets : null;
  const [presets, setPresets] = useState<Preset[] | null>(null);
  const [presetErr, setPresetErr] = useState<string | null>(null);
  useEffect(() => {
    if (!presetPath) return;
    let alive = true;
    setPresetErr(null);
    listPresetsApi(presetPath).then((x) => alive && setPresets(x)).catch((e) => alive && setPresetErr((e as Error).message));
    return () => { alive = false; };
  }, [presetPath]);

  const audio = p.mode.params.find((x) => x.key === "generate_audio");
  const cards = p.mode.params.filter((x) => x.type === "select" || x.type === "slider" || x.type === "preset");
  const touched = Boolean(p.prompt.trim()) || p.mode.inputs.some((s) => valueOf(s).length > 0);
  const [tried, setTried] = useState(false);
  const [nudge, setNudge] = useState(false);
  const message = up.error ?? p.error ?? p.missingKey ?? (touched || tried ? p.validation : null) ?? (tried && checkingNow ? "Проверяю референсы — пара секунд" : null);
  // Кнопка всегда активна: если чего-то не хватает — подсказываем и ставим курсор в промпт
  function tryGenerate() {
    setRejected(null);
    if (p.validation || p.missingKey || checkingNow) {
      setTried(true);
      setNudge(true);
      setTimeout(() => setNudge(false), 400);
      taRef.current?.focus();
      return;
    }
    setTried(false);
    p.onSubmit();
  }

  function slot(s: InputSpec) {
    const v = valueOf(s)[0];
    const pend = up.pending.find((x) => x.key === s.key);
    return (
      <div key={s.key} className={`vslot ${dragKey === s.key ? "drag" : ""} ${v ? "filled" : ""}`}
        {...(v ? { draggable: true, onDragStart: up.dragProps(s, 0).onDragStart } : {})}
        onDragOver={(e) => { e.preventDefault(); setDragKey(s.key); }}
        onDragLeave={() => setDragKey(null)}
        onDrop={(e) => { setDragKey(null); up.onDrop(e, s); }}
        onClick={() => (v ? openRef(s.key, v) : up.pick(s))}>
        {pend ? (
          <>
            {pend.kind === "image" ? <img className="pend" src={pend.preview} alt="" draggable={false} /> : <video className="pend" src={pend.preview} muted draggable={false} />}
            <div className="vslot-loading"><div className="spinner" /></div>
          </>
        ) : v ? (
          <>
            <MediaThumb url={v} kind={s.kind} />
            {badge(v)}
            <button className="vx" onClick={(e) => { e.stopPropagation(); p.onInput(s.key, []); }} aria-label="Убрать"><Icon name="x" size={12} /></button>
          </>
        ) : (
          <>
            <div className="vslot-empty"><Icon name="plus" size={18} /></div>
            {up.canLibrary(s) && (
              <button type="button" className="vslot-lib" title="Из своих генераций" onClick={(e) => { e.stopPropagation(); up.pickLibrary(s); }}>
                <Icon name="library" size={14} />
              </button>
            )}
          </>
        )}
        <span className="vslot-label">{s.label}{s.required ? " *" : ""}{v && s.key === "video_url" && srcDur ? ` · ${Math.round(srcDur)} с` : ""}</span>
      </div>
    );
  }

  function cardFor(spec: ParamSpec, idx: number) {
    const align = idx % 2 === 1 ? "right" : "left";
    const v = p.params[spec.key];
    if (spec.type === "select") {
      const cur = spec.options.find((o) => o.value === String(v ?? spec.default));
      return (
        <PillPopover key={spec.key} variant="card" width={220} title={spec.label} placement="up" align={align}
          label={<><span className="pc-label">{spec.label}</span><span className="pc-value">{cur?.label ?? String(v)}</span><Icon name="chevron" size={14} className="pc-chev" /></>}>
          {(close) => <OptionList grid={spec.options.every((o) => o.label.length <= 6)} options={spec.options} value={String(v ?? spec.default)} onPick={(x) => { p.onParam(spec.key, x); close(); }} />}
        </PillPopover>
      );
    }
    if (spec.type === "preset") {
      const cur = presets?.find((x) => x.id === v);
      return (
        <PillPopover key={spec.key} variant="card" width={292} title={spec.label} placement="up" align="left" className="preset-card"
          label={<><span className="pc-label">{spec.label}</span><span className="pc-value">{cur?.name ?? "Выбрать"}</span><Icon name="chevron" size={14} className="pc-chev" /></>}>
          {(close) => (
            <>
              <div className="pop-title">{spec.label}</div>
              {presetErr ? <div className="err small">{presetErr}</div> : !presets ? <div className="muted small">Загружаю стили…</div> : presets.length === 0 ? <div className="muted small">Higgsfield не вернул ни одного стиля</div> : (
                <div className="preset-grid">
                  {presets.map((x) => (
                    <button key={x.id} type="button" className={`preset ${x.id === v ? "on" : ""}`} onClick={() => { p.onParam(spec.key, x.id); close(); }} title={x.name}>
                      {x.preview_url ? (/\.(mp4|webm|mov)(\?|$)/i.test(x.preview_url)
                        ? <video src={x.preview_url} muted loop autoPlay playsInline />
                        : <img src={x.preview_url} alt="" loading="lazy" draggable={false} />) : <span className="preset-ph" />}
                      <span>{x.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </PillPopover>
      );
    }
    if (spec.type === "slider") {
      const n = Number(v ?? spec.default);
      return (
        <PillPopover key={spec.key} variant="card" width={260} title={spec.label} placement="up" align={align}
          label={<><span className="pc-label">{spec.label}</span><span className="pc-value">{n}{spec.unit ?? ""}</span><Icon name="chevron" size={14} className="pc-chev" /></>}>
          {() => (
            <>
              <div className="pop-title">{spec.label}: <b>{n} {spec.unit}</b></div>
              <input type="range" className="pop-range" min={spec.min} max={spec.max} step={spec.step} value={n}
                onChange={(e) => p.onParam(spec.key, Number(e.target.value))} />
              <div className="quick">
                {[spec.min, 5, 10, 15, 20, spec.max].filter((x, i, a) => x >= spec.min && x <= spec.max && a.indexOf(x) === i).map((x) => (
                  <button key={x} className={x === n ? "on" : ""} onClick={() => p.onParam(spec.key, x)}>{x}{spec.unit}</button>
                ))}
              </div>
            </>
          )}
        </PillPopover>
      );
    }
    return null;
  }

  return (
    <aside className="vpanel">
      {tabs.length > 1 && (
        <div className="vtabs">
          {tabs.map((m) => (
            <button key={m.id} className={m.id === p.mode.id ? "on" : ""} onClick={() => p.onMode(m.id)} title={m.label}>
              <img className="tabicon" src={modeIcon(m.id)} alt="" draggable={false} />{m.label.split(" → ")[0]}
            </button>
          ))}
        </div>
      )}

      <div className="vscroll">
        <PillPopover variant="card" className="hero-wrap" width={340} title="Сменить модель"
          label={
            <div className="hero" style={{ backgroundImage: `linear-gradient(90deg, rgba(0,0,0,.82) 0%, rgba(0,0,0,.45) 55%, rgba(0,0,0,0) 100%), ${heroFor(p.model.id)}` }}>
              <img className="hero-emblem" src={emblemWhiteFor(p.model.id)} alt="" draggable={false} />
              <span className="hero-change"><Icon name="pencil" size={13} /> Сменить</span>
              <div className="hero-title">{p.mode.label.toUpperCase()}</div>
              <div className="hero-sub">{p.model.name}</div>
            </div>
          }>
          {(close) => (
            <div className="opt-list">
              {p.models.map((m) => (
                <button key={m.id} type="button" className={`opt model with-emblem ${m.id === p.model.id ? "on" : ""}`} onClick={() => { p.onModel(m.id); close(); }}>
                  <img className="opt-emblem" src={emblemFor(m.id)} alt="" draggable={false} />
                  <span className="opt-body">
                    <b>{m.name}</b>
                    <span className="opt-hint">{m.vendor} · {m.description}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </PillPopover>

        {singles.length > 0 && <div className="vslots">{singles.map(slot)}</div>}

        {multis.length > 0 && (() => {
          const all = multis.flatMap((s) => valueOf(s).map((u, i) => ({ s, u, i })));
          const pend = up.pending.filter((x) => multis.some((s) => s.key === x.key));
          const total = multis.reduce((n, s) => n + s.max, 0);
          return (
            <div className={`vdrop ${dragKey === "multi" ? "drag" : ""} ${all.length ? "has" : ""}`}
              onDragOver={(e) => { e.preventDefault(); if (!up.isRefDrag(e)) setDragKey("multi"); }}
              onDragLeave={() => setDragKey(null)}
              onDrop={(e) => { setDragKey(null); up.onDrop(e); }}>
              {all.length === 0 && pend.length === 0 ? (
                <div className="vdrop-empty-wrap">
                <button className="vdrop-empty" onClick={() => up.pickAny()}>
                  <span className="vdrop-icons">{multis.map((s) => <span key={s.key}><Icon name={KIND_ICON[s.kind]} size={16} /></span>)}</span>
                  <b>{multis.length > 1 ? "Добавить референсы" : multis[0].label}</b>
                  <span className="muted small">{p.mode.textFallback ? "необязательно — без них видео строится по промпту" : multis.length > 1 ? multis.map((s) => s.label.split(" (")[0]).join(", ") : multis[0].hint ?? `до ${multis[0].max} файлов`}</span>
                </button>
                {up.canLibrary() && (
                  <button type="button" className="vdrop-lib" onClick={() => up.pickLibrary(multis.length === 1 ? multis[0] : undefined)}>
                    <Icon name="library" size={14} /> Из генераций
                  </button>
                )}
                </div>
              ) : (
                <>
                  <div className="vdrop-head"><span>{multis.length > 1 ? "Референсы" : multis[0].label}</span><span className="muted small">{all.length + pend.length}/{total}</span></div>
                  <div className="vthumbs">
                    {all.map(({ s, u, i }) => (
                      <div key={s.key + u + i} className="vthumb" title={`${s.label} — нажмите, чтобы открыть; перетащите, чтобы поменять порядок`} {...up.dragProps(s, i)}
                        onClick={() => openRef(s.key, u)}>
                        <MediaThumb url={u} kind={s.kind} />
                        {badge(u)}
                        <span className="tag">{s.kind === "image" ? "Ф" : s.kind === "video" ? "В" : "А"}{i + 1}</span>
                        <button onClick={(e) => { e.stopPropagation(); p.onInput(s.key, valueOf(s).filter((_, j) => j !== i)); }} aria-label="Убрать"><Icon name="x" size={11} /></button>
                      </div>
                    ))}
                    {pend.map((f) => (
                      <div key={f.id} className="vthumb loading">
                        {f.kind === "image" ? <img src={f.preview} alt="" draggable={false} /> : f.kind === "video" ? <video src={f.preview} muted draggable={false} /> : null}
                        <div className="spinner" />
                      </div>
                    ))}
                    {all.length + pend.length < total && <button className="vthumb add" onClick={() => up.pickAny()}><Icon name="plus" size={16} /></button>}
                    {all.length + pend.length < total && up.canLibrary() && (
                      <button className="vthumb add" title="Из своих генераций" onClick={() => up.pickLibrary(multis.length === 1 ? multis[0] : undefined)}><Icon name="library" size={16} /></button>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        })()}

        {needsPrecheck && checkInfo && !rejected && (
          <div className="pc-note warn">
            <Icon name="info" size={13} />
            <span>
              {checkInfo}
            </span>
            <button type="button" onClick={() => setCheckInfo(null)} aria-label="Скрыть"><Icon name="x" size={11} /></button>
          </div>
        )}
        {rejected && (
          <div className="pc-note">
            <Icon name="x" size={13} />
            <span>{rejected}</span>
            <button type="button" onClick={() => setRejected(null)} aria-label="Скрыть"><Icon name="x" size={11} /></button>
          </div>
        )}
        <div className="vprompt">
          <div className="vprompt-label">Промпт</div>
          <textarea ref={taRef} value={p.prompt} rows={5}
            placeholder={p.mode.id === "reference"
              ? (refTokens.length ? `Опишите видео и роль каждого референса — ${refTokens[0].token}…` : "Опишите сцену, действие, камеру и звук. Референсы — по желанию…")
              : p.mode.id === "image" ? "Опишите действие и движение камеры от первого кадра…"
              : p.mode.id === "swap" ? "Что заменить и на что: «замени кружку в руке на [изображение 1]»…"
              : p.mode.id === "motion" ? "Необязательно: уточните, кто из картинок кого играет и где…"
              : p.mode.id === "restyle" ? "Необязательно: что добавить к выбранному стилю…"
              : p.mode.id === "edit" ? "Что изменить в видео: «сделай ночь вместо дня, остальное оставь»…"
              : "Опишите сцену, действие, камеру и звук…"}
            onChange={(e) => p.onPrompt(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) p.onSubmit(); }} />
          <div className="vchips">
            {refTokens.length > 0 && (
              <PillPopover width={200} placement="up" label={<><Icon name="at" size={14} /> Элементы</>} title="Вставить ссылку на референс">
                {(close) => <OptionList options={refTokens.map((t) => ({ value: t.token, label: t.label, hint: t.token }))} value=""
                  onPick={(x) => { insertToken(x); close(); }} />}
              </PillPopover>
            )}
            {audio && (
              <button className={`pill ${p.params.generate_audio ? "on" : "off"}`} onClick={() => p.onParam("generate_audio", !p.params.generate_audio)}>
                <Icon name="sound" size={14} /> {p.params.generate_audio ? "Звук вкл" : "Без звука"}
              </button>
            )}
            <button className="pill" disabled={!p.prompt.trim()} title="Улучшить промпт в чате"
              onClick={() => sendToChat({ text: `Улучши промпт для ${p.model.name} (режим «${p.mode.label}»):\n${p.prompt}` })}>
              <Icon name="sparkle" size={14} /> Улучшить
            </button>
            <PromptsButton prompt={p.prompt} onPrompt={p.onPrompt} />
            <span className="price-tag" title="Примерная стоимость генерации">{p.priceText ?? `~${formatUsd(p.cost)}`}</span>
          </div>
        </div>

        <div className="pgrid">{cards.map(cardFor)}</div>
      </div>

      <div className="vfoot">
        {(message || p.mode.hint) && <div className={`small ${message ? "err" : "muted"}`}>{message ?? p.mode.hint}</div>}
        {!message && refVideoSec > 0 && (
          <div className="small muted">Видео-референсы оплачиваются: BytePlus считает и их секунды ({Math.round(refVideoSec)} с) вместе с результатом — цена на кнопке уже с ними.</div>
        )}
        <button className={`vgen ${nudge ? "nudge" : ""}`} onClick={tryGenerate} title={p.validation ?? p.missingKey ?? "Ctrl/Cmd + Enter"}>
          Сгенерировать
        </button>
        <div className="muted tiny-text">{p.model.priceNote}</div>
      </div>
      {up.fileInput}
      {refViewer.viewer}
    </aside>
  );
}
