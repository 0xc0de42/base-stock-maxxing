/**
 * Insert or replace an entry in an insertion-ordered cache. When a new key
 * would grow the map past `limit`, the oldest insertion is evicted first.
 * Replacing an existing key keeps its position and evicts nothing.
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.size >= limit && !map.has(key)) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}
