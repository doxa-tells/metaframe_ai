// Проверка решения «копировать / не копировать» для копии в Supabase: node scripts/mirror-test.mts
import assert from "node:assert/strict";
import { shouldMirror } from "../lib/mirrorPath.ts";

const yes = [
  "users/u0123456789.json", "users-email/abc.json", "u/u0123456789/ledger/pay~1780000000000-qr1~p1000",
  "u/u0123456789/jobs/image/8219999999999_abcdef01.d.json", "u/u0123456789/chats/c1.json", "u/u0123456789/favorites.json",
  "jobs/video/8219999999999_abcdef01.p.json", "chats/c1.json", "graphs/8219_g1.json", "settings/balances.json",
  "receipts/0f.json", "modlog/m1.json", "quarantine/image_1.json",
];
const no = [
  "uploads/abc-photo.png", "out/image_1/0.png", "usage/gen/u1/1-a", "locks/start/x/1", "precheck/seedance-v2/a.json",
  "pending-index/x~lane~q.json", "users/", "u/", "", "../users/x.json", "/users/x.json", "usersx/a.json", "user/a.json",
  "u/../../etc", "x".repeat(2000),
];
for (const p of yes) assert.equal(shouldMirror(p), true, `копировать: ${p}`);
for (const p of no) assert.equal(shouldMirror(p), false, `не копировать: ${p.slice(0, 60)}`);
console.log(`ok: ${yes.length} копируются, ${no.length} нет`);
