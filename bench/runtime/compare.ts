/**
 * Cross-runtime benchmark: builds the suite once per target, measures cold
 * start, runs the throughput suite, and prints a side-by-side comparison.
 *
 * Targets:
 *   node      — bundled JS on Node.js
 *   bun       — bundled JS on Bun (JIT)
 *   bytecode  — `bun build --compile --bytecode` standalone executable
 *   aot       — `bun build --compile --aot` standalone executable (experimental)
 *
 * Usage:
 *   npm run bench:runtime
 *   npm run bench:runtime -- --targets=node,bun --filter=sqlite --startup-runs=20
 *
 * Env: BENCH_TIME_MS (per-task time budget, default 400).
 * Output: console tables + bench/.out/runtime-report.{md,json}
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { SuiteResult, TaskResult } from './suite';

const ROOT = resolve(__dirname, '..', '..');
const OUT = join(ROOT, 'bench', '.out');
const ENTRY = join(ROOT, 'bench', 'runtime', 'suite.ts');

interface Target {
  id: string;
  label: string;
  /** Build command (argv), run from ROOT. */
  build: string[];
  artifact: string;
  /** Command to execute the artifact. */
  run: string[];
}

const TARGETS: Target[] = [
  {
    id: 'node',
    label: `node`,
    build: ['bun', 'build', ENTRY, '--target=node', `--outfile=${join(OUT, 'suite.node.js')}`],
    artifact: join(OUT, 'suite.node.js'),
    run: ['node', join(OUT, 'suite.node.js')],
  },
  {
    id: 'bun',
    label: 'bun',
    build: ['bun', 'build', ENTRY, '--target=bun', `--outfile=${join(OUT, 'suite.bun.js')}`],
    artifact: join(OUT, 'suite.bun.js'),
    run: ['bun', join(OUT, 'suite.bun.js')],
  },
  {
    id: 'bytecode',
    label: 'bun --bytecode',
    build: [
      'bun',
      'build',
      ENTRY,
      '--compile',
      '--bytecode',
      `--outfile=${join(OUT, 'suite-bytecode')}`,
    ],
    artifact: join(OUT, 'suite-bytecode'),
    run: [join(OUT, 'suite-bytecode')],
  },
  {
    id: 'aot',
    label: 'bun --aot',
    build: ['bun', 'build', ENTRY, '--compile', '--aot', `--outfile=${join(OUT, 'suite-aot')}`],
    artifact: join(OUT, 'suite-aot'),
    run: [join(OUT, 'suite-aot')],
  },
];

interface TargetReport {
  target: Target;
  version?: string;
  sizeMb?: number;
  startupMs?: number;
  idleRssMb?: number;
  suite?: SuiteResult;
  error?: string;
}

function arg(name: string): string | undefined {
  return process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function exec(argv: string[], extraArgs: string[] = []) {
  const [cmd, ...rest] = argv;

  return spawnSync(cmd, [...rest, ...extraArgs], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  });
}

function hasCommand(cmd: string): string | null {
  const result = spawnSync(cmd, ['--version'], { encoding: 'utf8' });

  return result.status === 0 ? result.stdout.trim() : null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);

  return sorted[Math.floor(sorted.length / 2)];
}

function measureStartup(target: Target, runs: number): { ms: number; rssMb: number } {
  const timings: number[] = [];
  const rss: number[] = [];

  // One untimed run warms the OS file cache.
  exec(target.run, ['--startup']);

  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const result = exec(target.run, ['--startup']);

    timings.push(performance.now() - start);

    if (result.status !== 0) {
      throw new Error(`startup run failed: ${result.stderr.trim().split('\n').pop()}`);
    }

    rss.push((JSON.parse(result.stdout.trim()) as { rssMb: number }).rssMb);
  }

  return { ms: median(timings), rssMb: median(rss) };
}

function fmtOps(value: number | null | undefined): string {
  if (value === null || value === undefined) {
    return 'n/a';
  }

  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }

  return value.toFixed(1);
}

function fmtRatio(value: number | null | undefined, base: number | null | undefined): string {
  if (!value || !base) {
    return '';
  }

  return ` (${(value / base).toFixed(2)}x)`;
}

function buildRows(reports: TargetReport[]): string[][] {
  const ok = reports.filter((r) => r.suite);
  const base = reports.find((r) => r.target.id === 'node')?.suite ?? ok[0]?.suite;
  const keys: Array<[string, string]> = [];

  for (const report of ok) {
    for (const task of report.suite?.tasks ?? []) {
      if (!keys.some(([g, n]) => g === task.group && n === task.name)) {
        keys.push([task.group, task.name]);
      }
    }
  }

  const find = (suite: SuiteResult | undefined, group: string, name: string) =>
    suite?.tasks.find((t: TaskResult) => t.group === group && t.name === name);

  return keys.map(([group, name]) => {
    const baseTask = find(base, group, name);

    return [
      group,
      name,
      ...reports.map((report) => {
        const task = find(report.suite, group, name);

        if (!task) {
          return report.error ? 'failed' : '-';
        }

        if (task.error) {
          return `error`;
        }

        return `${fmtOps(task.opsPerSec)}${report === reports[0] ? '' : fmtRatio(task.opsPerSec, baseTask?.opsPerSec)}`;
      }),
    ];
  });
}

function markdownTable(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;

  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

function main(): void {
  const wanted = (arg('targets') ?? TARGETS.map((t) => t.id).join(',')).split(',');
  const filter = arg('filter');
  const startupRuns = Number(arg('startup-runs') ?? 15);
  const bunVersion = hasCommand('bun');
  const nodeVersion = hasCommand('node');

  if (!bunVersion) {
    console.error('bun is required to build the benchmark artifacts (https://bun.sh).');
    process.exit(1);
  }

  mkdirSync(OUT, { recursive: true });

  const targets = TARGETS.filter((t) => wanted.includes(t.id));
  const reports: TargetReport[] = [];

  for (const target of targets) {
    const report: TargetReport = { target };

    reports.push(report);
    console.error(`\n▶ ${target.label}: build`);

    const build = exec(target.build);

    if (build.status !== 0) {
      report.error = `build failed: ${build.stderr.trim().split('\n').slice(-3).join(' ')}`;
      console.error(`  ${report.error}`);
      continue;
    }

    report.sizeMb = statSync(target.artifact).size / 1024 / 1024;

    try {
      console.error(`  startup ×${startupRuns}`);
      const startup = measureStartup(target, startupRuns);

      report.startupMs = startup.ms;
      report.idleRssMb = startup.rssMb;
    } catch (error) {
      report.error = (error as Error).message;
      console.error(`  ${report.error}`);
      continue;
    }

    console.error('  suite');

    const run = exec(target.run, filter ? [`--filter=${filter}`] : []);
    const lastLine = run.stdout.trim().split('\n').pop() ?? '';

    try {
      report.suite = JSON.parse(lastLine) as SuiteResult;
      report.version = report.suite.version;
    } catch {
      report.error = `suite failed: ${(run.stderr || run.stdout).trim().split('\n').slice(-3).join(' ')}`;
      console.error(`  ${report.error}`);
    }
  }

  const header = ['group', 'task', ...reports.map((r) => `${r.target.label} ops/s`)];
  const rows = buildRows(reports);
  const summaryHeader = [
    'target',
    'version',
    'artifact',
    'cold start (median)',
    'RSS after startup',
  ];
  const summaryRows = reports.map((r) => [
    r.target.label,
    r.version ?? (r.target.id === 'node' ? (nodeVersion ?? '?') : bunVersion),
    r.sizeMb === undefined ? '-' : `${r.sizeMb.toFixed(r.sizeMb < 1 ? 2 : 1)} MB`,
    r.startupMs === undefined ? 'n/a' : `${r.startupMs.toFixed(1)} ms`,
    r.idleRssMb === undefined ? 'n/a' : `${r.idleRssMb.toFixed(0)} MB`,
  ]);
  const errors = reports.flatMap((r) => [
    ...(r.error ? [`- **${r.target.label}**: ${r.error}`] : []),
    ...(r.suite?.tasks ?? [])
      .filter((t) => t.error)
      .map((t) => `- **${r.target.label}** › ${t.group} › ${t.name}: ${t.error}`),
  ]);
  const markdown = [
    '# express-memorize — runtime benchmark',
    '',
    `${new Date().toISOString()} · ${process.platform}/${process.arch} · BENCH_TIME_MS=${process.env.BENCH_TIME_MS ?? 400}`,
    '',
    markdownTable(summaryHeader, summaryRows),
    '',
    'Cold start and RSS: median over `--startup` runs (import + one memory and one SQLite set/get, then exit).',
    '',
    'Throughput (higher is better; ratio vs first target in parentheses). Bulk rows are runs/s of a one-shot operation over 5k entries (median of 7).',
    '',
    markdownTable(header, rows),
    ...(errors.length > 0 ? ['', '## Errors', '', ...errors] : []),
    '',
  ].join('\n');

  writeFileSync(join(OUT, 'runtime-report.md'), markdown);
  writeFileSync(
    join(OUT, 'runtime-report.json'),
    JSON.stringify(
      reports.map(({ target, ...rest }) => ({ target: target.id, ...rest })),
      null,
      2,
    ),
  );

  console.log(`\n${markdown}`);
  console.error(`Report written to ${join(OUT, 'runtime-report.md')}`);
}

main();
