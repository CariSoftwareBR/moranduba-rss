import "server-only";
import { createContext, Script } from "node:vm";

/** Tempo máximo de uma avaliação e quantas podem estourar antes de a regex ser desligada na rodada. */
const TIMEOUT_MS = 250;
const MAX_TIMEOUTS = 3;

const context = createContext({ re: null as RegExp | null, text: "" });
const script = new Script("re.test(text)");

/** Um só quantificador (e nenhuma repetição de grupo) não tem como explodir: dispensa o cronômetro. */
const isCheap = (source: string) => (source.replace(/\\./g, "").match(/[*+?{]/g)?.length ?? 0) <= 1;

/**
 * Avalia a regex do usuário com limite de tempo. `isSafeRegex` barra as formas clássicas, mas
 * padrões como `.*.*.*.*!` ainda custam tempo polinomial e travariam o processo inteiro.
 */
export function timedRegexTester(source: string): (text: string) => boolean {
  const re = new RegExp(source, "iu");
  if (isCheap(source)) return (text) => re.test(text);
  let timeouts = 0;
  return (text) => {
    if (timeouts >= MAX_TIMEOUTS) return false;
    context.re = re;
    context.text = text;
    try {
      return script.runInContext(context, { timeout: TIMEOUT_MS }) as boolean;
    } catch (error) {
      if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
      if (++timeouts === MAX_TIMEOUTS) console.warn("[rules] regex lenta demais, ignorada nesta rodada");
      return false;
    } finally {
      context.re = null;
      context.text = "";
    }
  };
}
