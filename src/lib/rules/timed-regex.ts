import "server-only";
import { createContext, Script } from "node:vm";

/** Tempo máximo de uma avaliação, e o total que as lentas podem somar antes de a regex ser desligada na rodada. */
const TIMEOUT_MS = 250;
const BUDGET_MS = 1000;
/** Uma avaliação normal leva bem menos que isto; só as lentas contam no total. */
const SLOW_MS = 2;

const context = createContext({ re: null as RegExp | null, text: "" });
const script = new Script("re.test(text)");

/** Sem repetição nem alternância não há o que retroceder: dispensa o cronômetro. */
const isLinear = (source: string) => !/[*+?{|]/.test(source);

/**
 * Avalia a regex do usuário com limite de tempo. `isSafeRegex` barra as formas clássicas, mas
 * padrões como `.*.*.*.*!` ainda custam tempo polinomial e travariam o processo inteiro.
 */
export function timedRegexTester(source: string): (text: string) => boolean {
  const re = new RegExp(source, "iu");
  if (isLinear(source)) return (text) => re.test(text);
  let spent = 0;
  return (text) => {
    if (spent >= BUDGET_MS) return false;
    context.re = re;
    context.text = text;
    const start = performance.now();
    try {
      return script.runInContext(context, { timeout: TIMEOUT_MS }) as boolean;
    } catch (error) {
      if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
      return false;
    } finally {
      const took = performance.now() - start;
      if (took > SLOW_MS) spent += took;
      if (spent >= BUDGET_MS) console.warn("[rules] regex lenta demais, ignorada nesta rodada");
      context.re = null;
      context.text = "";
    }
  };
}
