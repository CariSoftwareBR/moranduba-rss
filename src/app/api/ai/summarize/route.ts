import { streamText } from "ai";
import { getLocale } from "next-intl/server";
import { z } from "zod";
import { accessibleArticles } from "@/lib/article-state";
import { db } from "@/lib/db";
import { getApiUser } from "@/lib/session";
import { getUserSettings } from "@/lib/app-settings";
import { resolveModel } from "@/lib/ai/providers";
import { answerInLanguage, articleText, errorMessage, languageInstruction } from "@/lib/ai/content";
import { aiStreamHeaders, isCompleteAnswer } from "@/lib/ai/stream";
import { aiQuotaResponse, allowSharedAiCall } from "@/lib/ai/quota";
import { jsonBodyError, MAX_AI_JSON_BYTES, readJsonBody } from "@/lib/api/json-body";

const body = z.object({ articleId: z.string(), force: z.boolean().optional() });

export async function POST(request: Request) {
  const user = await getApiUser(request);
  if (!user) return new Response("Unauthorized", { status: 401 });

  const raw = await readJsonBody(request, MAX_AI_JSON_BYTES);
  if (!raw.ok) return jsonBodyError(raw.status);
  const parsed = body.safeParse(raw.value);
  if (!parsed.success) return new Response("Bad request", { status: 400 });
  const { articleId, force } = parsed.data;

  const article = await db.article.findFirst({
    where: { id: articleId, ...accessibleArticles(user.id) },
  });
  if (!article) return new Response("Not found", { status: 404 });

  const settings = await getUserSettings(user.id);
  let resolved;
  try {
    resolved = await resolveModel(user.id);
  } catch (err) {
    return Response.json({ error: errorMessage(err, await getLocale()) }, { status: 400 });
  }

  const cacheKey = {
    articleId,
    providerId: resolved.provider.id,
    userId: resolved.provider.userId ? user.id : "",
    model: resolved.modelId,
    language: settings.language,
    // Revisão do prompt: resumos antigos foram gravados no idioma da matéria.
    kind: "summary-v2",
  };
  if (!force) {
    const cached = await db.articleSummary.findUnique({ where: { articleId_providerId_userId_model_language_kind: cacheKey } });
    if (cached) {
      return new Response(cached.content, {
        headers: { "content-type": "text/plain; charset=utf-8", "x-cached": "1", "x-model": cached.model },
      });
    }
  }
  // Depois do cache: reler um texto pronto não gasta a chave compartilhada.
  if (!allowSharedAiCall(user.id, resolved.provider.userId == null)) return aiQuotaResponse();

  const result = streamText({
    model: resolved.model,
    // "Parar" no leitor fecha a requisição: interrompe também a geração no provedor.
    abortSignal: request.signal,
    instructions: `${languageInstruction(settings.language)}
Você resume artigos para um leitor de RSS, em Markdown.
Formato: uma frase TL;DR em negrito, depois 3 a 6 tópicos curtos com os pontos principais. Se houver números, datas ou nomes relevantes, mantenha-os. Não invente nada que não esteja no texto.
Traduza o conteúdo ao resumir: o resumo sai no idioma pedido acima, nunca no idioma da matéria.`,
    prompt: answerInLanguage(settings.language, articleText(article)),
    maxOutputTokens: 800,
    onFinish: async ({ text, finishReason }) => {
      // Texto interrompido pela metade (pela pessoa ou pelo limite de tokens) não vai para o cache.
      if (request.signal.aborted || !text.trim() || !isCompleteAnswer(finishReason)) return;
      await db.articleSummary.upsert({
        where: { articleId_providerId_userId_model_language_kind: cacheKey },
        create: { ...cacheKey, content: text },
        update: { content: text, createdAt: new Date() },
      });
    },
    onError: ({ error }) => console.error("[ai:summarize]", errorMessage(error)),
  });

  return result.toTextStreamResponse({ headers: aiStreamHeaders(resolved.modelId) });
}
