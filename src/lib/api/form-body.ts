import "server-only";
import { LocalizedError } from "@/lib/localized-error";
import { readLimited } from "@/lib/read-limited";

/** Sobra para marcar milhares de itens de uma vez; o corpo é lido antes de saber quem está pedindo. */
const MAX_FORM_BYTES = 2 * 1024 * 1024;

/** Campos de um POST das APIs de sincronização (urlencoded ou multipart). `null` = corpo grande demais. */
export async function readFormBody(request: Request): Promise<[string, string][] | null> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await readLimited(request.body, MAX_FORM_BYTES);
  } catch (error) {
    if (error instanceof LocalizedError && error.key === "responseTooLarge") return null;
    throw error;
  }
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("multipart/form-data")) {
    const form = await new Response(bytes, { headers: { "content-type": type } }).formData();
    return [...form.entries()].map(([k, v]) => [k, String(v)]);
  }
  return [...new URLSearchParams(new TextDecoder().decode(bytes))];
}
