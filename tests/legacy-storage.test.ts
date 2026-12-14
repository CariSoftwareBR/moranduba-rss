import { describe, expect, it } from "vitest";
import { migrateLegacyStorage } from "../src/lib/legacy-storage";

/** Storage em memória: as chaves são propriedades enumeráveis, como no localStorage. */
function fakeStorage(entries: Record<string, string>): Storage {
  const store = { ...entries } as Record<string, string>;
  Object.defineProperties(store, {
    getItem: { value: (key: string) => (Object.hasOwn(store, key) ? store[key] : null) },
    setItem: { value: (key: string, value: string) => void (store[key] = value) },
    removeItem: { value: (key: string) => void delete store[key] },
  });
  return store as unknown as Storage;
}

describe("legacy browser storage", () => {
  it("moves old keys to the current prefix without overwriting newer values", () => {
    const storage = fakeStorage({
      "openrss:sidebar-width": "300",
      "openrss:chat-model": "old",
      "moranduba:chat-model": "new",
      unrelated: "x",
    });
    migrateLegacyStorage(storage);
    expect({ ...storage }).toEqual({ "moranduba:sidebar-width": "300", "moranduba:chat-model": "new", unrelated: "x" });
  });
});
