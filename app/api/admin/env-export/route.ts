import { NextResponse, type NextRequest } from "next/server";
import { constants, createCipheriv, publicEncrypt, randomBytes, timingSafeEqual } from "crypto";
import { errorResponse } from "@/lib/http";
import { requireCtx } from "@/lib/me";

// ВРЕМЕННО, на один раз (переезд): переносит ключи провайдеров из переменных Vercel в новую версию.
// Значения Sensitive в Vercel не читаются, поэтому их отдаёт сама студия — только зашифрованными открытым ключом ниже.
// Закрытый ключ есть только на машине владельца; ответ без него бесполезен. В журнал значения не пишутся.
// Отдаются только перечисленные ключи (секреты самой студии — пароль, ключи сессий и хранилища, Supabase — нет).
// После переноса удалить этот файл и строку в proxy.ts.
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEA7dHvsjRK8XvQkDOyEL9w
qMHVk5mtUgQRI2ySz+2Hv50tlYd4PgNnfUoILwB3hrNgo1FQE8kdA6r9D+TcyfkF
d8yz4M8r+cz2IfEz5XbRqVUbVJBQrX/9vd5+9ZRbR/yy45aH3FR+bfbtRtTYAbBr
xloRXz46Tie6YXZk6sWF2UCgA8yYfkpBbZtAhYsM7dkCes1cIbZ5h5dWT7rqgFrP
TvPgb46pJWOP6hVFstd2UjNWWtQDlt4kkYDsgmttN7yTdESVIKEFX1QhajLM2TS5
+/OiABSpu5pKCfaWlC+LLXkpIbPCRLw+IHP9KPpRpYzw7b34SvoKwHctlgu1bfnP
G1QAOc9BKM42nTU3DpEB0EUFHlR3rUK2PIrFAOCmf76OSrfvT76iK02GBQYkhONQ
7NpS5bD5McmGhhARD/ihxtdOBJ7gPF1rdRlLzhSVu4cH1jYlxEsvlf7mmk1AY0E7
JpqQr/E/YkvDlCsG0/gcndx7U9zO7u9cZe1KUEzGuMGMt86Pa5ZQo3WzTGYP3/09
EctKzr6VyAy82Vdt3au7lHQPBHFjvsXMksCjrWmruBR0BYKCM8T+aoZoEIgCo3b7
01EeST3S/i+WfDOEGkQbQO53b1gFU7tXYMw4BfDYBP5oaj8/mHgDf6WoCPs/+SuI
igfOkz4GWxHM8aQHuYDQKRECAwEAAQ==
-----END PUBLIC KEY-----`;

const NAMES = [
  "ARK_API_KEY", "ARK_BASE_URL", "BYTEPLUS_ACCESS_KEY", "BYTEPLUS_SECRET_KEY", "BYTEPLUS_OPENAPI_HOST", "BYTEPLUS_PROJECT", "BYTEPLUS_REGION",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_BASE_URL", "GEMINI_CHAT_MODEL", "GEMINI_OMNI_MODEL",
  "NANO_BANANA_MODEL", "NANO_BANANA_PRO_MODEL", "NANO_BANANA_LITE_MODEL",
  "HF_API_KEY", "HF_API_KEY_ID", "HF_API_KEY_SECRET", "HF_API_BASE_URL",
  "DASHSCOPE_API_KEY", "ALIBABA_WORKSPACE_ID", "ALIBABA_BASE_URL", "ALIBABA_REGION",
  "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL",
  "RESEND_API_KEY", "MAIL_FROM", "TURNSTILE_SECRET_KEY", "TURNSTILE_SITE_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET",
];

function byToken(req: NextRequest): boolean {
  const want = (process.env.MIRROR_TOKEN || "").trim();
  const got = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (want.length < 32 || !got) return false;
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  try {
    if (!byToken(req)) await requireCtx({ admin: true });
    const env: Record<string, string> = {};
    for (const n of NAMES) {
      const v = process.env[n];
      if (typeof v === "string" && v !== "") env[n] = v;
    }
    const aes = randomBytes(32), iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", aes, iv);
    const data = Buffer.concat([c.update(JSON.stringify(env), "utf8"), c.final()]);
    const key = publicEncrypt({ key: PUBLIC_KEY, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aes);
    return NextResponse.json(
      { alg: "RSA-OAEP-256+A256GCM", key: key.toString("base64"), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64"), count: Object.keys(env).length },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    return errorResponse(e);
  }
}
