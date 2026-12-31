import "server-only";
import { LocalizedError } from "@/lib/localized-error";
import { readLimited } from "@/lib/read-limited";

/** Chat longo do teste de regressão (~5 MB) ainda cabe; o processo não aceita corpo sem teto. */
export const MAX_CHAT_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_ASK_JSON_BYTES = 1024 * 1024;
export const MAX_AI_JSON_BYTES = 64 * 1024;

export type JsonBody = { ok: true; value: unknown } | { ok: false; status: 400 | 413 };

/** Lê JSON com teto de bytes. Corpo grande demais → 413; JSON inválido → 400. */
export async function readJsonBody(request: Request, maxBytes: number): Promise<JsonBody> {
  try {
    const bytes = await readLimited(request.body, maxBytes);
    if (bytes.byteLength === 0) return { ok: false, status: 400 };
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch (error) {
    if (error instanceof LocalizedError && error.key === "responseTooLarge") return { ok: false, status: 413 };
    return { ok: false, status: 400 };
  }
}

export function jsonBodyError(status: 400 | 413) {
  return new Response(status === 413 ? "Payload too large" : "Bad request", { status });
}
