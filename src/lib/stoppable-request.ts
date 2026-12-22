/** Logo após o início, o segundo clique de um clique duplo cairia no "Parar". */
const DOUBLE_CLICK_MS = 400;

/** Requisição que a pessoa pode parar pelo mesmo botão que a iniciou. */
export class StoppableRequest {
  private readonly controller = new AbortController();
  private readonly startedAt = Date.now();

  get signal() {
    return this.controller.signal;
  }

  /** Clique em "Parar". */
  stop() {
    if (Date.now() - this.startedAt >= DOUBLE_CLICK_MS) this.abort();
  }

  /** Interrompe sem condição (ex.: fechar o painel). */
  abort() {
    this.controller.abort();
  }
}
