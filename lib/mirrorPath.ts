// Какие файлы хранилища копируются в Supabase (таблица legacy_files) на время переезда — см. MIGRATION.md в mono.
// Чистая функция без зависимостей: проверяется скриптом scripts/mirror-test.mts.
// Не копируются медиа (uploads/, out/), счётчики (usage/), замки (locks/), кэш проверок (precheck/) и метки очереди (pending-index/).
export const MIRROR_PREFIXES = ["users/", "users-email/", "u/", "jobs/", "chats/", "graphs/", "settings/", "receipts/", "modlog/", "quarantine/"];

export function shouldMirror(path: string): boolean {
  if (!path || path.length > 1024 || path.includes("..") || path.startsWith("/")) return false;
  return MIRROR_PREFIXES.some((p) => path.startsWith(p) && path.length > p.length);
}
