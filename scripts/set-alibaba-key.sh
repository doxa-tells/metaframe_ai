#!/bin/bash
# Кладёт ключ Alibaba Model Studio из буфера обмена в Vercel, предварительно проверив его у Alibaba.
# Ключ не печатается и не попадает в аргументы команд.
set -euo pipefail
cd "$(dirname "$0")/.."
WS="${ALIBABA_WORKSPACE_ID:-ws-usmmdlnblz9ayubu}"
REGION="${ALIBABA_REGION:-ap-southeast-1}"
K="$(pbpaste | tr -d '[:space:]')"
if [ -z "$K" ]; then echo "✗ Буфер обмена пуст. Скопируйте ключ и запустите снова."; exit 1; fi
CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$K" | curl -s -o /dev/null -w '%{http_code}' --max-time 20 -K - "https://$WS.$REGION.maas.aliyuncs.com/api/v1/tasks/key-check-00000000" || true)"
if [ "$CODE" = "401" ] || [ "$CODE" = "000" ]; then
  echo "✗ Alibaba не принял то, что лежит в буфере (ответ $CODE, длина ${#K} символов). В Vercel ничего не менялось."
  echo "  Скопируйте ключ в консоли (Settings → API Key) и запустите команду снова."
  exit 1
fi
echo "✓ Alibaba принял ключ (ответ $CODE). Сохраняю в Vercel…"
npx vercel env rm DASHSCOPE_API_KEY production --confirm-name DASHSCOPE_API_KEY >/dev/null 2>&1 || true
printf '%s' "$K" | npx vercel env add DASHSCOPE_API_KEY production >/dev/null
echo "✓ Ключ сохранён в Vercel."
