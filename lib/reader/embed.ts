import type { Embedder } from "./ranking.ts";
/** Deterministic hashed bag-of-words embedding (no model download). */
export const embed: Embedder = (text) => {
  const vector = new Array<number>(256).fill(0);
  for (const token of text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    vector[hash % vector.length] += 1;
  }
  return vector;
};
