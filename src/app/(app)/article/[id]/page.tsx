import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { markStorySiblingsRead } from "@/lib/article-state";
import { getArticle } from "@/lib/queries";
import { requireUser } from "@/lib/session";
import { StandaloneReader } from "./standalone-reader";

/** Enviado por public/sw.js ao guardar artigos para ler offline (o segundo, por service workers de antes da troca de nome). */
const OFFLINE_SYNC_HEADERS = ["x-moranduba-offline-sync", "x-openrss-offline-sync"];

export default async function ArticlePage({ params }: PageProps<"/article/[id]">) {
  const { id } = await params;
  const user = await requireUser();
  const article = await getArticle(user.id, id);
  if (!article) notFound();

  // O service worker baixa artigos para leitura offline: isso não conta como leitura.
  const requestHeaders = await headers();
  const offlineSync = OFFLINE_SYNC_HEADERS.some((name) => requestHeaders.get(name) === "1");
  let state = article.state;
  if (!state?.isRead && !offlineSync) {
    state = await db.userArticle.upsert({
      where: { userId_articleId: { userId: user.id, articleId: id } },
      create: { userId: user.id, articleId: id, isRead: true, readAt: new Date() },
      update: { isRead: true, readAt: new Date() },
    });
    await markStorySiblingsRead(user.id, id);
  }
  const [providers, ttsProviders] = await Promise.all([
    db.aiProvider.count({ where: { enabled: true, OR: [{ userId: user.id }, { userId: null }] } }),
    db.ttsProvider.count({ where: { enabled: true, OR: [{ userId: user.id }, { userId: null }] } }),
  ]);

  return <StandaloneReader article={{ ...article, state }} aiEnabled={providers > 0} ttsEnabled={ttsProviders > 0} />;
}
