// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { LFRUCache } from './lfru-cache';

describe('LFRUCache', () => {
  test('Returns and replaces values in both partitions', () => {
    const cache = new LFRUCache<number>(1, 1);
    expect(cache.get('a')).toBeUndefined();
    cache.set('a', 1);
    cache.set('a', 2);
    expect(cache.get('a')).toBe(2);
    cache.set('a', 3);
    expect(cache.get('a')).toBe(3);
  });

  test('Evicts the least frequently used entry, oldest first', () => {
    const cache = new LFRUCache<string>(1, 2);
    cache.set('frequent', 'frequent');
    cache.get('frequent');
    cache.get('frequent');
    cache.set('other', 'other');
    // Takes the only privileged slot, so `frequent` becomes evictable
    cache.get('other');

    cache.set('once-1', 'once-1');
    cache.set('once-2', 'once-2');
    cache.set('once-3', 'once-3');

    expect(cache.get('once-1')).toBeUndefined();
    expect(cache.get('once-2')).toBeUndefined();
    expect(cache.get('once-3')).toBe('once-3');
    expect(cache.get('frequent')).toBe('frequent');
  });

  test.each([1, 2])('Entries in regular use survive a flood of keys used %d time(s)', (uses) => {
    const cache = new LFRUCache<string>(2, 3);
    const regular = ['a', 'b'];
    for (const key of regular) {
      cache.set(key, key);
      for (let i = 0; i < 5; i++) {
        cache.get(key);
      }
    }

    const flood: string[] = [];
    for (let i = 0; i < 100; i++) {
      const key = `flood-${i}`;
      flood.push(key);
      cache.set(key, key);
      if (uses > 1) {
        cache.get(key);
      }
    }

    for (const key of regular) {
      expect(cache.get(key)).toBe(key);
    }
    let retained = 0;
    for (const key of flood) {
      if (cache.get(key)) {
        retained++;
      }
    }
    expect(retained).toBe(3);
  });
});
