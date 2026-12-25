// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { LRUCache } from '@medplum/core';

interface CacheEntry<T> {
  value: T;
  uses: number;
}

/**
 * LFRU cache (least frequently, recently used).
 *
 * New entries go into an unprivileged partition, which evicts the least frequently used entry. An entry that is read
 * again moves to a privileged partition, whose least recently used entry takes its place in the unprivileged one.
 *
 * Unlike in an LRU cache, a flood of keys that are used once does not evict the entries in regular use.
 */
export class LFRUCache<T> {
  private readonly privilegedMax: number;
  private readonly unprivilegedMax: number;
  private readonly privileged: LRUCache<CacheEntry<T>>;
  private readonly unprivileged = new Map<string, CacheEntry<T>>();
  private privilegedSize = 0;

  /**
   * @param privilegedMax - The maximum number of entries in the privileged partition.
   * @param unprivilegedMax - The maximum number of entries in the unprivileged partition.
   */
  constructor(privilegedMax: number, unprivilegedMax: number) {
    this.privilegedMax = privilegedMax;
    this.unprivilegedMax = unprivilegedMax;
    this.privileged = new LRUCache(privilegedMax);
  }

  /**
   * Returns the value for the given key.
   * @param key - The key to retrieve.
   * @returns The value if found; undefined otherwise.
   */
  get(key: string): T | undefined {
    let entry = this.privileged.get(key);
    if (!entry) {
      entry = this.unprivileged.get(key);
      if (!entry) {
        return undefined;
      }
      this.promote(key, entry);
    }
    entry.uses++;
    return entry.value;
  }

  /**
   * Sets the value for the given key.
   * @param key - The key to set.
   * @param value - The value to set.
   */
  set(key: string, value: T): void {
    const existing = this.privileged.get(key) ?? this.unprivileged.get(key);
    if (existing) {
      existing.value = value;
      return;
    }
    if (this.unprivileged.size >= this.unprivilegedMax) {
      this.evictLeastFrequentlyUsed();
    }
    this.unprivileged.set(key, { value, uses: 1 });
  }

  private promote(key: string, entry: CacheEntry<T>): void {
    this.unprivileged.delete(key);
    if (this.privilegedSize < this.privilegedMax) {
      this.privilegedSize++;
    } else {
      // LRUCache keeps its keys in order from least to most recently used
      const demotedKey = this.privileged.keys().next().value as string;
      this.unprivileged.set(demotedKey, this.privileged.get(demotedKey) as CacheEntry<T>);
      this.privileged.delete(demotedKey);
    }
    this.privileged.set(key, entry);
  }

  private evictLeastFrequentlyUsed(): void {
    let evictedKey: string | undefined;
    let fewestUses = Infinity;
    for (const [key, { uses }] of this.unprivileged) {
      if (uses < fewestUses) {
        evictedKey = key;
        fewestUses = uses;
      }
    }
    if (evictedKey !== undefined) {
      this.unprivileged.delete(evictedKey);
    }
  }
}
