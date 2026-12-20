import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Bench } from 'tinybench';
import type { Memorize } from '../src/domain/Memorize';
import { memorize } from '../src/memorize';
import { canUseNativeSqlite } from '../src/SqliteMemorizeStore';

const ENTRIES = 5_000;

function withCache<T>(
  options: Parameters<typeof memorize>[0],
  fn: (cache: Memorize) => T | Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), 'express-memorize-bench-'));
  const cache = memorize({ ttl: Infinity, ...options, storage: { type: 'sqlite', directory } });

  return Promise.resolve(fn(cache)).finally(() => {
    cache.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
}

function fill(cache: Memorize, count: number, tagEvery = 0): void {
  for (let i = 0; i < count; i++) {
    const tags = tagEvery > 0 && i % tagEvery === 0 ? ['hot'] : undefined;

    cache.set(`/api/items/${i}`, { id: i, name: `item_${i}` }, { tags });
  }
}

/** Times a one-shot destructive operation over a freshly filled cache. */
async function timeOnce(
  label: string,
  options: Parameters<typeof memorize>[0],
  setup: (cache: Memorize) => void,
  op: (cache: Memorize) => unknown,
): Promise<{ task: string; 'ms (total)': string }> {
  return withCache(options, async (cache) => {
    setup(cache);

    const start = performance.now();

    await op(cache);

    return { task: label, 'ms (total)': (performance.now() - start).toFixed(2) };
  });
}

export async function runSqliteBench() {
  if (!canUseNativeSqlite()) {
    console.log('\n=== SQLite store — skipped (node:sqlite unavailable) ===');

    return;
  }

  console.log(`\n=== SQLite store — per-operation throughput (${ENTRIES} entries) ===`);

  await withCache({}, async (plain) => {
    await withCache({ maxEntries: ENTRIES }, async (capped) => {
      await withCache({ maxTotalBytes: 64_000 }, async (byteCapped) => {
        fill(plain, ENTRIES);
        fill(capped, ENTRIES);

        const bench = new Bench({ iterations: 5_000, warmupIterations: 200 });

        let i = 0;

        bench
          .add('set() overwrite', () => {
            plain.set(`/api/items/${i++ % ENTRIES}`, { v: i });
          })
          .add('set() at maxEntries (LRU evict)', () => {
            capped.set(`/new/${i++}`, { v: i });
          })
          .add('set() under maxTotalBytes', () => {
            byteCapped.set(`/bytes/${i++}`, { v: i, pad: 'x'.repeat(64) });
          })
          .add('getValue() hit', () => {
            plain.getValue(`/api/items/${i++ % ENTRIES}`);
          })
          .add('getValue() miss', () => {
            plain.getValue(`/missing/${i++}`);
          });

        await bench.run();
        console.table(bench.table());
      });
    });
  });

  console.log(`\n=== SQLite store — bulk operations (${ENTRIES} entries) ===`);

  const rows = [
    await timeOnce(
      'clear()',
      {},
      (c) => fill(c, ENTRIES),
      (c) => c.clear(),
    ),
    await timeOnce(
      'clearAsync()',
      {},
      (c) => fill(c, ENTRIES),
      (c) => c.clearAsync(),
    ),
    await timeOnce(
      'deleteMatching("/api/items/1*")',
      {},
      (c) => fill(c, ENTRIES),
      (c) => c.deleteMatching('/api/items/1*'),
    ),
    await timeOnce(
      'deleteByTag("hot") — 10% tagged',
      {},
      (c) => fill(c, ENTRIES, 10),
      (c) => c.deleteByTag('hot'),
    ),
    await timeOnce(
      'expire sweep (size() after TTL)',
      {},
      (c) => {
        for (let i = 0; i < ENTRIES; i++) {
          c.set(`/ttl/${i}`, i, 1);
        }

        const until = Date.now() + 5;

        while (Date.now() < until) {
          // wait for every entry to expire
        }
      },
      (c) => c.size(),
    ),
  ];

  console.table(rows);
}

if (require.main === module) {
  void runSqliteBench();
}
