import "server-only";
import { listItems, readAnyJSON, statFile } from "./storage";
import { mirrorOn, selectRows, upsertRows, type Row } from "./mirror";
import { MIRROR_PREFIXES, shouldMirror } from "./mirrorPath";

// Заливка и сверка копии в Supabase (POST /api/admin/mirror). Два прохода порциями:
//  1) по бакету: файла нет в таблице или метка версии другая — прочитать (расшифровать) и записать;
//  2) по таблице: строки, файла которых в бакете больше нет, отметить удалёнными.
// Курсор — состояние прохода; вызывающий повторяет запрос, пока done не станет true. Повтор безопасен.

type State = { phase: "bucket" | "table"; p: number; c?: string; after?: string };
export type FillResult = { done: boolean; cursor?: string; written: number; deleted: number; errors: string[] };

const PORTION = 100;
const enc = (s: State) => Buffer.from(JSON.stringify(s)).toString("base64url");
const dec = (c?: string): State => {
  if (!c) return { phase: "bucket", p: 0 };
  const s = JSON.parse(Buffer.from(c, "base64url").toString()) as State;
  if ((s.phase !== "bucket" && s.phase !== "table") || !Number.isInteger(s.p)) throw Object.assign(new Error("Неверный курсор"), { status: 400 });
  return s;
};
// Значение для фильтра Data API: в кавычках, кавычки и обратная косая экранируются
const quote = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

async function pool<T>(items: T[], n: number, run: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await run(items[i++]); }));
}

export async function mirrorFill(cursor: string | undefined, budgetMs: number): Promise<FillResult> {
  if (!mirrorOn) throw Object.assign(new Error("Копия выключена: нет SUPABASE_URL и SUPABASE_SERVICE_KEY"), { status: 503 });
  const until = Date.now() + budgetMs;
  const st = dec(cursor);
  const res: FillResult = { done: false, written: 0, deleted: 0, errors: [] };

  while (Date.now() < until) {
    if (st.phase === "bucket") {
      if (st.p >= MIRROR_PREFIXES.length) { st.phase = "table"; st.p = 0; st.c = undefined; continue; }
      const { items, cursor: next } = await listItems(MIRROR_PREFIXES[st.p], PORTION, st.c);
      const paths = items.map((i) => i.pathname).filter(shouldMirror);
      const have = new Map<string, { etag: string | null; deleted_at: string | null }>();
      if (paths.length) {
        for (const r of await selectRows(`path=in.(${paths.map(quote).map(encodeURIComponent).join(",")})`)) have.set(r.path, r);
      }
      const rows: Row[] = [];
      await pool(paths, 8, async (path) => {
        try {
          const row = have.get(path);
          if (row && !row.deleted_at && row.etag) {
            const s = await statFile(path);
            if (s?.etag && s.etag === row.etag) return;
          }
          const f = await readAnyJSON(path);
          if (f) rows.push({ path, body: f.data, etag: f.etag ?? null, deleted_at: null });
        } catch (e) {
          res.errors.push(`${path}: ${(e as Error).message}`);
        }
      });
      await upsertRows(rows, 20_000);
      res.written += rows.length;
      if (next) st.c = next; else { st.p++; st.c = undefined; }
      continue;
    }
    // Проход по таблице: порядок и сравнение «после» — по правилам самой базы
    const q = `deleted_at=is.null&order=path.asc&limit=${PORTION}` + (st.after ? `&path=gt.${encodeURIComponent(st.after)}` : "");
    const rows = await selectRows(q);
    if (!rows.length) { res.done = true; return res; }
    const gone: Row[] = [];
    const at = new Date().toISOString();
    await pool(rows, 8, async (r) => {
      try {
        if (!shouldMirror(r.path) || !(await statFile(r.path))) gone.push({ path: r.path, body: null, etag: null, deleted_at: at });
      } catch (e) {
        res.errors.push(`${r.path}: ${(e as Error).message}`);
      }
    });
    await upsertRows(gone, 20_000);
    res.deleted += gone.length;
    st.after = rows[rows.length - 1].path;
  }
  res.cursor = enc(st);
  return res;
}
