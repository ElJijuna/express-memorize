/**
 * Runtime-agnostic benchmark suite. The same bundle runs on Node.js, Bun (JIT),
 * and Bun standalone executables (bytecode / AOT) so results are comparable.
 *
 * Usage:
 *   <runtime> suite.js            → JSON results on stdout
 *   <runtime> suite.js --startup  → minimal cold-start workload, then exit
 *   <runtime> suite.js --filter=sqlite
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bench } from 'tinybench';
import type { Memorize } from '../../src/domain/Memorize';
import { memorize } from '../../src/memorize';
import { canUseNativeSqlite } from '../../src/SqliteMemorizeStore';
import { createSerializer } from '../../src/serializer';

export interface TaskResult {
  group: string;
  name: string;
  /** Operations per second (mean). For one-shot bulk tasks: runs per second. */
  opsPerSec: number | null;
  /** Mean latency in microseconds. */
  latencyUs: number | null;
  /** Relative margin of error, in %. */
  rme: number | null;
  samples: number;
  error?: string;
}

export interface SuiteResult {
  runtime: string;
  version: string;
  platform: string;
  arch: string;
  tasks: TaskResult[];
}

const TASK_TIME_MS = Number(process.env.BENCH_TIME_MS ?? 400);
const ENTRIES = 5_000;
const BULK_RUNS = 7;
const small = { id: 1, name: 'small', ok: true };
const large = Array.from({ length: 2_000 }, (_, i) => ({
  id: i,
  name: `user_${i}`,
  score: i / 7,
  nested: { active: i % 2 === 0, tags: [`tag_${i % 10}`, `tag_${i % 5}`] },
}));
const tempDirs: string[] = [];
const caches: Memorize[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'express-memorize-rt-'));

  tempDirs.push(dir);

  return dir;
}

function track(cache: Memorize): Memorize {
  caches.push(cache);

  return cache;
}

function sqliteCache(options: Parameters<typeof memorize>[0] = {}): Memorize {
  return track(
    memorize({ ttl: Infinity, ...options, storage: { type: 'sqlite', directory: tempDir() } }),
  );
}

function fill(cache: Memorize, count: number, tagEvery = 0): void {
  for (let i = 0; i < count; i++) {
    const tags = tagEvery > 0 && i % tagEvery === 0 ? ['hot'] : undefined;

    cache.set(`/api/items/${i}`, { id: i, name: `item_${i}` }, { tags });
  }
}

function runtimeInfo(): { runtime: string; version: string } {
  const versions = process.versions as Record<string, string | undefined>;

  if (versions.bun) {
    return { runtime: 'bun', version: versions.bun };
  }

  return { runtime: 'node', version: process.versions.node };
}

type BenchFn = () => unknown;

/** Guards against a miscompiled or no-op path being reported as a speedup. */
function check(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`correctness check failed: ${message}`);
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function throughput(group: string, tasks: Array<[string, BenchFn]>): Promise<TaskResult[]> {
  const bench = new Bench({ time: TASK_TIME_MS, warmupTime: 100 });

  for (const [name, fn] of tasks) {
    bench.add(name, fn);
  }

  await bench.run();

  return bench.tasks.map((task) => {
    const result = task.result as
      | {
          state: string;
          error?: Error;
          throughput?: { mean: number };
          latency?: { mean: number; rme: number; samplesCount: number };
        }
      | undefined;

    if (result?.state !== 'completed' || !result.latency || !result.throughput) {
      return {
        group,
        name: task.name,
        opsPerSec: null,
        latencyUs: null,
        rme: null,
        samples: 0,
        error: result?.error?.message ?? result?.state ?? 'not run',
      };
    }

    return {
      group,
      name: task.name,
      opsPerSec: result.throughput.mean,
      latencyUs: result.latency.mean * 1_000,
      rme: result.latency.rme,
      samples: result.latency.samplesCount,
    };
  });
}

/** Times a destructive operation over a freshly prepared cache; reports the median. */
async function oneShot(
  group: string,
  name: string,
  setup: () => Memorize,
  op: (cache: Memorize) => unknown,
): Promise<TaskResult> {
  const timings: number[] = [];

  try {
    for (let run = 0; run < BULK_RUNS; run++) {
      const cache = setup();
      const start = performance.now();

      await op(cache);
      timings.push(performance.now() - start);
      cache.dispose();
    }
  } catch (error) {
    return {
      group,
      name,
      opsPerSec: null,
      latencyUs: null,
      rme: null,
      samples: 0,
      error: (error as Error).message,
    };
  }

  timings.sort((a, b) => a - b);

  const medianMs = timings[Math.floor(timings.length / 2)];

  return {
    group,
    name,
    opsPerSec: 1_000 / medianMs,
    latencyUs: medianMs * 1_000,
    rme: null,
    samples: timings.length,
  };
}

async function serializerGroup(): Promise<TaskResult[]> {
  const json = createSerializer('json');
  const v8 = createSerializer('v8');
  const jsonLarge = json.serialize(large);
  const v8Large = v8.serialize(large);

  return throughput('serializer', [
    ['json serialize large', () => json.serialize(large)],
    ['v8 serialize large', () => v8.serialize(large)],
    ['json deserialize large', () => json.deserialize(jsonLarge)],
    ['v8 deserialize large', () => v8.deserialize(v8Large)],
  ]);
}

async function memoryGroup(): Promise<TaskResult[]> {
  const cache = track(memorize({ ttl: Infinity }));
  const capped = track(memorize({ ttl: Infinity, maxEntries: ENTRIES }));

  fill(cache, ENTRIES);
  fill(capped, ENTRIES);

  let i = 0;
  let factoryCalls = 0;

  const factory = async () => {
    factoryCalls++;

    return small;
  };

  check(sameJson(cache.getValue('/api/items/1'), { id: 1, name: 'item_1' }), 'memory hit value');
  check(cache.getValue('/missing/x') === undefined, 'memory miss is undefined');
  check(
    sameJson(await cache.remember('/api/items/1', factory), { id: 1, name: 'item_1' }),
    'remember hit value',
  );
  check(factoryCalls === 0, 'remember hit must not call the factory');

  const results = await throughput('memory', [
    ['set() small', () => cache.set(`/api/items/${i++ % ENTRIES}`, small)],
    ['set() at maxEntries (LRU)', () => capped.set(`/new/${i++}`, small)],
    ['getValue() hit', () => cache.getValue(`/api/items/${i++ % ENTRIES}`)],
    ['getValue() miss', () => cache.getValue(`/missing/${i++}`)],
    ['remember() hit', () => cache.remember('/api/items/1', factory)],
    [
      'remember() hit (awaited)',
      async () => {
        await cache.remember('/api/items/1', factory);
      },
    ],
    ['deleteMatching (5k keys, no match)', () => cache.deleteMatching('/nope/*')],
  ]);

  check(factoryCalls === 0, 'remember hit called the factory during the bench');
  check(capped.size() === ENTRIES, `LRU cache should hold ${ENTRIES}, has ${capped.size()}`);
  check(capped.getValue('/api/items/0') === undefined, 'LRU should have evicted the oldest key');
  check(cache.size() === ENTRIES, 'deleteMatching with no match must not delete');

  return results;
}

async function sqliteGroup(): Promise<TaskResult[]> {
  const cache = sqliteCache();
  const capped = sqliteCache({ maxEntries: ENTRIES });
  const byteCapped = sqliteCache({ maxTotalBytes: 64_000 });

  fill(cache, ENTRIES);
  fill(capped, ENTRIES);

  let i = 0;

  check(sameJson(cache.getValue('/api/items/1'), { id: 1, name: 'item_1' }), 'sqlite hit value');
  check(cache.getValue('/missing/x') === undefined, 'sqlite miss is undefined');

  const results = await throughput('sqlite', [
    ['set() overwrite', () => cache.set(`/api/items/${i++ % ENTRIES}`, { v: i })],
    ['set() at maxEntries (LRU)', () => capped.set(`/new/${i++}`, { v: i })],
    ['set() under maxTotalBytes', () => byteCapped.set(`/b/${i++}`, { v: i, pad: 'x'.repeat(64) })],
    ['getValue() hit', () => cache.getValue(`/api/items/${i++ % ENTRIES}`)],
    ['getValue() miss', () => cache.getValue(`/missing/${i++}`)],
  ]);

  check(capped.size() === ENTRIES, `sqlite LRU cache should hold ${ENTRIES}, has ${capped.size()}`);
  check(byteCapped.byteSize() <= 64_000, 'sqlite maxTotalBytes exceeded');

  return results;
}

async function sqliteBulkGroup(): Promise<TaskResult[]> {
  const group = 'sqlite bulk (5k)';
  const filled = (tagEvery = 0) => {
    const cache = sqliteCache();

    fill(cache, ENTRIES, tagEvery);

    return cache;
  };

  return [
    await oneShot(group, 'clear()', filled, (c) => c.clear()),
    await oneShot(group, 'clearAsync()', filled, (c) => c.clearAsync()),
    await oneShot(group, 'deleteMatching()', filled, (c) => c.deleteMatching('/api/items/1*')),
    await oneShot(
      group,
      'deleteByTag() 10%',
      () => filled(10),
      (c) => c.deleteByTag('hot'),
    ),
  ];
}

async function asyncGroup(): Promise<TaskResult[]> {
  const yieldCache = track(memorize({ serializer: 'json', ttl: Infinity }));
  const workerCache = track(
    memorize({
      serializer: 'json',
      ttl: Infinity,
      asyncSerializer: 'worker',
      asyncSerializerThresholdBytes: 0,
    }),
  );

  let i = 0;

  return throughput('async', [
    ['setAsync() large (yield)', () => yieldCache.setAsync(`/y/${i++ % 50}`, large)],
    ['setAsync() large (worker)', () => workerCache.setAsync(`/w/${i++ % 50}`, large)],
  ]);
}

/** Minimal workload used to measure process cold start. */
function startup(): void {
  const cache = memorize({ ttl: 1_000 });

  cache.set('k', small);
  cache.getValue('k');

  if (canUseNativeSqlite()) {
    const directory = mkdtempSync(join(tmpdir(), 'express-memorize-rt-'));
    const sqlite = memorize({ storage: { type: 'sqlite', directory } });

    sqlite.set('k', small);
    sqlite.getValue('k');
    sqlite.dispose();
    rmSync(directory, { recursive: true, force: true });
  }

  cache.dispose();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes('--startup')) {
    startup();
    process.stdout.write(`${JSON.stringify({ rssMb: process.memoryUsage().rss / 1024 / 1024 })}\n`);

    return;
  }

  const filter = args.find((arg) => arg.startsWith('--filter='))?.slice('--filter='.length);
  const groups: Array<[string, () => Promise<TaskResult[]>]> = [
    ['serializer', serializerGroup],
    ['memory', memoryGroup],
    ['sqlite', sqliteGroup],
    ['sqlite-bulk', sqliteBulkGroup],
    ['async', asyncGroup],
  ];
  const tasks: TaskResult[] = [];

  for (const [id, run] of groups) {
    if (filter && !id.includes(filter)) {
      continue;
    }

    if (id.startsWith('sqlite') && !canUseNativeSqlite()) {
      continue;
    }

    try {
      tasks.push(...(await run()));
    } catch (error) {
      tasks.push({
        group: id,
        name: '(group failed)',
        opsPerSec: null,
        latencyUs: null,
        rme: null,
        samples: 0,
        error: (error as Error).message,
      });
    }

    for (const cache of caches.splice(0)) {
      cache.dispose();
    }
  }

  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }

  const result: SuiteResult = {
    ...runtimeInfo(),
    platform: process.platform,
    arch: process.arch,
    tasks,
  };

  process.stdout.write(`${JSON.stringify(result)}\n`);
}

void (async () => {
  try {
    await main();
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
})();
