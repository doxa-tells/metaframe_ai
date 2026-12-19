import { getMaintenance } from "@/lib/maintenance";
import { withBase } from "@/lib/base";

export const dynamic = "force-dynamic";
export const metadata = { title: "Технические работы — MetaFrame" };

// Экран техработ: сюда proxy.ts переписывает любую страницу, пока режим включён (кроме владельца)
export default async function MaintenancePage() {
  const m = await getMaintenance();
  return (
    <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div style={{ maxWidth: 460, textAlign: "center", display: "flex", flexDirection: "column", gap: 14 }}>
        <h1 style={{ fontSize: 24, margin: 0 }}>Технические работы</h1>
        <p style={{ margin: 0, lineHeight: 1.5, opacity: 0.85 }}>{m.message}</p>
        <a className="btn" href={withBase("/")} style={{ alignSelf: "center" }}>Проверить снова</a>
      </div>
    </main>
  );
}
