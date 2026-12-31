/** O registro já existe (violação de unicidade), por exemplo criado ao mesmo tempo por outra requisição. */
export function isUniqueConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}
