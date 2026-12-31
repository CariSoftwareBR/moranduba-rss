import "server-only";
import { Cron } from "croner";
import { tuneDatabase } from "@/lib/db";
import { applyRetention, refreshDueFeeds } from "@/lib/feeds/refresh";
import { classifyPending } from "@/lib/ai/classify";
import { applyTextRules, enrichNewArticles, indexPendingEmbeddings } from "@/lib/feeds/pipeline";
import { groupRecentStories } from "@/lib/feeds/stories";
import { fillPendingPreviewImages } from "@/lib/feeds/preview-image";
import { runScheduledDigests } from "@/lib/ai/digest";
import { acquireLock, withLock } from "./lock";
import { backupSqlite, maintainSqlite, pruneAudioCache } from "./maintenance";

const globalForJobs = globalThis as unknown as { morandubaJobs?: Cron[] };

export async function startScheduler() {
  if (globalForJobs.morandubaJobs) return;
  await tuneDatabase().catch((err) => console.error("[jobs] tuneDatabase", err));
  // Agrupa os artigos recentes que chegaram antes do agrupamento existir (ou de uma falha).
  // No máximo uma vez por dia: o lock não é liberado e vence em 24 h, então reinícios seguidos
  // (deploys, crash loop) não repetem o reprocessamento de milhares de títulos.
  // Se falhar, o lock é liberado para a próxima inicialização tentar de novo.
  void acquireLock("group-stories-boot", 24 * 3600_000)
    .then(async (release) => {
      if (!release) return;
      try {
        await groupRecentStories();
      } catch (err) {
        await release();
        throw err;
      }
    })
    .catch((err) => console.error("[jobs] groupRecentStories", err));

  const log = (name: string) => (err: unknown) => console.error(`[jobs:${name}]`, err);

  globalForJobs.morandubaJobs = [
    new Cron("* * * * *", { protect: true }, async () => {
      // Refresh solta o lock antes da IA: classificação e embeddings não seguram a atualização dos feeds.
      const created = await withLock("refresh", 10 * 60_000, () => refreshDueFeeds()).catch(log("refresh"));
      if (!created) return;
      if (created.length) console.log(`[jobs:refresh] ${created.length} artigos novos`);
      // Fora do lock: se ele estiver ocupado (ou preso por um reinício), a IA é retomada depois, mas
      // as regras de texto e os avisos destes artigos se perderiam.
      await applyTextRules(created);
      await withLock("process-articles", 10 * 60_000, async () => {
        await enrichNewArticles(created);
        await classifyPending();
      }).catch(log("process"));
      await withLock("embeddings", 10 * 60_000, () => indexPendingEmbeddings()).catch(log("embeddings"));
    }),
    // Capas (og:image) dos artigos recentes cujo feed não traz imagem, a cada duas horas.
    new Cron("30 */2 * * *", { protect: true }, async () => {
      await withLock("preview-images", 5 * 60_000, () => fillPendingPreviewImages()).catch(log("preview-images"));
    }),
    new Cron("5 * * * *", { protect: true }, async () => {
      await withLock("digest", 30 * 60_000, () => runScheduledDigests()).catch(log("digest"));
    }),
    new Cron("30 3 * * *", { protect: true }, async () => {
      await withLock("retention", 30 * 60_000, async () => {
        const removed = await applyRetention();
        if (removed) console.log(`[jobs:retention] ${removed} artigos removidos`);
        const audios = await pruneAudioCache();
        if (audios) console.log(`[jobs:retention] ${audios} áudios antigos removidos do cache`);
        await maintainSqlite();
      }).catch(log("retention"));
    }),
    // Domingo de madrugada: cópia do SQLite (só com MORANDUBA_SQLITE_BACKUP=true).
    new Cron("15 4 * * 0", { protect: true }, async () => {
      await withLock("backup", 60 * 60_000, async () => {
        const file = await backupSqlite();
        if (file) console.log(`[jobs:backup] ${file}`);
      }).catch(log("backup"));
    }),
  ];
  console.log("[jobs] agendador iniciado");
}
