import "server-only";
import { createContext, Script } from "node:vm";
import type { RegexTester } from "./engine";

/** Limite de cada execução cronometrada e do total da regex na rodada; depois disso ela é desligada. */
const TIMEOUT_MS = 250;
const BUDGET_MS = 1000;

type Batch = { re: RegExp; texts: string[]; results: boolean[]; index: number };

const context = createContext({ batch: null as Batch | null });
// `index` fica no lote: depois de um estouro, dá para saber em que texto parou e seguir dali.
const script = new Script("for (; batch.index < batch.texts.length; batch.index++) batch.results[batch.index] = batch.re.test(batch.texts[batch.index]);");

/** Sem repetição nem alternância não há o que retroceder: dispensa o cronômetro. */
const isLinear = (source: string) => !/[*+?{|]/.test(source);

/**
 * Avalia a regex do usuário com limite de tempo. `isSafeRegex` barra as formas clássicas, mas
 * padrões como `.*.*.*.*!` ainda custam tempo polinomial e travariam o processo inteiro.
 * Armar o cronômetro custa bem mais que uma regex normal: com muitos textos, chame `prepare` antes,
 * que avalia todos em uma execução só.
 */
export function timedRegexTester(source: string): RegexTester {
  const re = new RegExp(source, "iu");
  if (isLinear(source)) return (text) => re.test(text);

  const known = new Map<string, boolean>();
  let spent = 0;

  const prepare = (all: string[]) => {
    const texts = [...new Set(all)].filter((text) => !known.has(text));
    const batch: Batch = { re, texts, results: [], index: 0 };
    let stoppedAt = -1;
    while (batch.index < texts.length && spent < BUDGET_MS) {
      const start = performance.now();
      context.batch = batch;
      try {
        script.runInContext(context, { timeout: TIMEOUT_MS });
      } catch (error) {
        if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
        spent += performance.now() - start;
        if (spent >= BUDGET_MS) console.warn("[rules] regex lenta demais, ignorada no resto da rodada");
        // Duas paradas no mesmo texto: é ele que não termina. Senão, só retoma de onde parou.
        if (batch.index === stoppedAt) batch.index++;
        stoppedAt = batch.index;
      } finally {
        context.batch = null;
      }
    }
    texts.forEach((text, i) => known.set(text, batch.results[i] ?? false));
  };

  const test = (text: string) => {
    if (!known.has(text)) prepare([text]);
    return known.get(text) ?? false;
  };
  return Object.assign(test, { prepare });
}
