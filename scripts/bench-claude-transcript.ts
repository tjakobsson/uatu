#!/usr/bin/env bun
/**
 * Opt-in benchmark for multi-gigabyte Claude Code transcripts (openspec
 * change scale-claude-transcripts-to-gigabytes). Never part of `bun test`.
 *
 *   bun run bench:claude-transcript -- --gb 1
 *   bun run bench:claude-transcript -- --gb 4 --dir /var/tmp --keep
 *   bun run bench:claude-transcript -- --file /var/tmp/uatu-claude-bench-x/transcript.jsonl
 *   bun run bench:claude-transcript -- --gb 1 --seed ~/.claude/projects/<dir>/<id>.jsonl
 *   bun run bench:claude-transcript -- --gb 1 --dir /var/tmp --max-rss 512
 *
 * It generates a transcript of about N GiB by concatenating copies of a seed
 * transcript, rewriting the UUIDs and toolu_/msg_/req_ ids in each copy so
 * they stay unique. The default seed is synthetic (prose, code, tool calls
 * with 20 KB results, images); `--seed` uses a real transcript instead, which
 * stays on this machine. The file goes to a new directory under `--dir`
 * (default: the OS temp directory; on Linux that is often RAM-backed tmpfs, so
 * pass a disk path for large sizes) and is removed afterwards unless `--keep`.
 * The index's row log goes to the same directory, or beside `--file`: an
 * unlinked file, so none of it is left behind.
 *
 * The steps run in one child process (apart from this one, which generates the
 * file), so peak RSS covers all of them together and the after-GC figures
 * include the reading the first step retains:
 *
 * - recovery scan: the interrupted-commit recovery scan over the whole file
 *   when no turn is past the boundary, its worst case (a P1 path). It runs
 *   first, before any index exists, so it still reports if cold indexing dies;
 * - cold read: a transcript index's first read and newest page, as the
 *   provider performs it on first open;
 * - older page: the page before it, from the same reading;
 * - resume crons: the crons a resumed session reads from the warm index
 *   (a P1 path; it should read 0 bytes);
 * - attribution changed: the newest page after the model attribution changed
 *   (it should read 0 bytes);
 * - undo: the newest page with a revert boundary staged at the middle turn
 *   (it should read 0 bytes);
 *
 * Each step is reported as soon as it finishes (on stderr under `--json`), so
 * a run that dies on a later step (for example out of memory while indexing
 * 4 GiB) still shows the earlier ones. Reported per step: wall time, transcript bytes read, longest event-loop
 * stall (a 10 ms interval timer's largest gap), and for the process: peak
 * RSS, and heap and RSS after a full GC with the reading still retained. RSS
 * covers the scan worker, a thread of the same process; the heap is the main
 * thread's alone. `--max-rss <MiB>` fails the run when peak RSS exceeds it;
 * 512 is the ceiling per workspace session.
 */
import {
  mkdir,
  mkdtemp,
  rm,
  stat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { isReversibleTurn } from "../src/chat/claude/transcript";
import {
  TranscriptIndex,
  type TranscriptSource,
} from "../src/chat/claude/transcript-index";
import { scanTranscript } from "../src/chat/claude/transcript-one-pass";
import { claudeHistoryWorkload } from "../tests/fixtures/chat-performance";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const MAX_SEED_BYTES = 64 * MIB;

const { values: options } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    gb: { type: "string", default: "1" },
    dir: { type: "string" },
    seed: { type: "string" },
    file: { type: "string" },
    keep: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    "max-rss": { type: "string" },
    measure: { type: "string" },
  },
});

if (options.measure) {
  // One line per finished step, then the summary: the parent relays them live.
  const result = await measure(options.measure, step => console.log(JSON.stringify({ step })));
  console.log(JSON.stringify({ summary: result }));
  process.exit(0);
}

const gigabytes = Number(options.gb);
if (!Number.isFinite(gigabytes) || gigabytes <= 0) {
  console.error(`--gb must be a positive number of GiB, not "${options.gb}"`);
  process.exit(1);
}
const maxRssMiB = options["max-rss"] === undefined ? Infinity : Number(options["max-rss"]);
if (!(maxRssMiB > 0)) {
  console.error(`--max-rss must be a positive number of MiB, not "${options["max-rss"]}"`);
  process.exit(1);
}

let directory: string | undefined;
let file = options.file;
try {
  if (!file) {
    const parent = options.dir ?? os.tmpdir();
    await mkdir(parent, { recursive: true });
    directory = await mkdtemp(path.join(parent, "uatu-claude-bench-"));
    file = path.join(directory, "transcript.jsonl");
    const started = performance.now();
    await generate(file, gigabytes * GIB, options.seed);
    if (!options.json) console.error(`generated ${((await stat(file)).size / GIB).toFixed(2)} GiB in ${((performance.now() - started) / 1000).toFixed(1)} s: ${file}`);
  }
  const child = Bun.spawn([process.execPath, import.meta.path, "--measure", file], { stdout: "pipe", stderr: "inherit" });
  let measurement: Measurement | undefined;
  let pending = "";
  const handle = (line: string) => {
    if (!line.trim()) return;
    const message = JSON.parse(line) as { step?: NamedStep; summary?: Measurement };
    if (message.step) (options.json ? console.error : console.log)(describe(message.step.name, message.step.result));
    if (message.summary) measurement = message.summary;
  };
  for await (const chunk of child.stdout) {
    pending += Buffer.from(chunk).toString();
    const lines = pending.split("\n");
    pending = lines.pop()!;
    lines.forEach(handle);
  }
  handle(pending);
  const exitCode = await child.exited;
  if (exitCode !== 0 || !measurement) throw new Error(`measurement failed with exit code ${exitCode}; the steps above finished first`);
  const report = { revision: Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"]).stdout.toString().trim(), bun: Bun.version,
    host: { platform: os.platform(), cpu: os.cpus()[0]?.model, cores: os.cpus().length, memoryGiB: +(os.totalmem() / GIB).toFixed(1) },
    ...measurement };
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printSummary(report);
  if (report.peakRssMiB > maxRssMiB) {
    console.error(`peak RSS ${report.peakRssMiB} MiB exceeds --max-rss ${maxRssMiB}`);
    process.exitCode = 1;
  }
} finally {
  if (directory && !options.keep) await rm(directory, { recursive: true, force: true });
  else if (directory) console.error(`kept ${directory}`);
}

type StepName = "coldRead" | "olderPage" | "resumeCrons" | "attributionChanged" | "undo" | "recoveryScan";
type NamedStep = { name: StepName; result: Step };
type Step = { ms: number; bytesRead: number; longestStallMs: number; [detail: string]: number | boolean };
type Measurement = {
  fileBytes: number;
  steps: Record<StepName, Step>;
  peakRssMiB: number;
  afterGc: { heapMiB: number; rssMiB: number };
};

/** Runs in the child: every step against one transcript index. */
async function measure(transcript: string, report: (step: NamedStep) => void): Promise<Measurement> {
  const fileBytes = (await stat(transcript)).size;
  const index = new TranscriptIndex(undefined, { directory: path.dirname(transcript) });
  const source: TranscriptSource = { file: transcript, sidechains: false, parentSessionId: "bench" };
  const bytes = () => index.work.bytesRead;
  const steps = {} as Record<StepName, Step>;
  const run = async (name: StepName, measured: () => Promise<Step>) => {
    const result = await measured();
    steps[name] = result;
    report({ name, result });
  };
  // First, before any index exists: the scan holds nothing, so it reports
  // even if indexing the file later runs out of memory.
  let scanned = 0;
  await run("recoveryScan", () => step(() => scanned, async () => {
    let turns = 0;
    const result = await scanTranscript(transcript, line => {
      if (isReversibleTurn(line)) turns++;
    });
    scanned = result.bytesRead;
    return { turns };
  }));
  let cursor: string | undefined;
  await run("coldRead", () => step(bytes, async () => {
    const page = (await index.read(source)).page(undefined, 50);
    cursor = page.nextCursor;
    return { items: page.items.length, entriesNormalized: index.work.entriesNormalized };
  }));
  await run("olderPage", () => step(bytes, async () => ({ items: (await index.read(source)).page(cursor, 50).items.length, rebuilds: index.work.rebuilds })));
  await run("resumeCrons", () => step(bytes, async () => ({ crons: (await index.read(source)).crons(Date.now()).alive.length })));
  const newest = (shown: TranscriptSource) => step(bytes, async () => ({ items: (await index.read(shown)).page(undefined, 50).items.length, rebuilds: index.work.rebuilds }));
  await run("attributionChanged", () => newest({ ...source, resolveModel: id => `${id}[1m]` }));
  const turns = (await index.read(source)).turns.count;
  await run("undo", () => newest({ ...source, boundary: Math.floor(turns / 2) }));
  Bun.gc(true);
  const memory = process.memoryUsage();
  const retained = (await index.read(source)).length;
  return {
    fileBytes,
    steps: { ...steps, coldRead: { ...steps.coldRead, retainedItems: retained } },
    peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    afterGc: { heapMiB: Math.round(memory.heapUsed / MIB), rssMiB: Math.round(memory.rss / MIB) },
  };
}

async function step(bytes: () => number, run: () => Promise<Record<string, number | boolean>>): Promise<Step> {
  let longestStallMs = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    longestStallMs = Math.max(longestStallMs, now - last - 10);
    last = now;
  }, 10);
  const before = bytes();
  const started = performance.now();
  try {
    const details = await run();
    const ms = performance.now() - started;
    // The interval's own last gap, if the step ended inside a stall.
    longestStallMs = Math.max(longestStallMs, performance.now() - last - 10);
    return { ms: Math.round(ms), bytesRead: bytes() - before, longestStallMs: Math.max(0, Math.round(longestStallMs)), ...details };
  } finally {
    clearInterval(timer);
  }
}

/** Writes copies of the seed until the file reaches `target` bytes. */
async function generate(output: string, target: number, seedFile: string | undefined): Promise<void> {
  // A seed is a template that is copied, not a transcript to replicate.
  if (seedFile && (await stat(seedFile)).size > MAX_SEED_BYTES) {
    throw new Error(`--seed ${seedFile} is larger than ${MAX_SEED_BYTES / MIB} MiB; pass a smaller transcript as the seed (it is repeated up to --gb)`);
  }
  let seed = seedFile ? await Bun.file(seedFile).text() : syntheticSeed();
  if (!seed.endsWith("\n")) seed += "\n";
  const writer = Bun.file(output).writer({ highWaterMark: 8 * MIB });
  try {
    // Count what is written: rewriting ids lengthens each copy past the seed.
    for (let copy = 0, written = 0; written < target; copy++) {
      const text = rewriteIds(seed, copy);
      writer.write(text);
      written += Buffer.byteLength(text);
      await writer.flush();
    }
  } finally {
    await writer.end();
  }
}

/** The shared synthetic workload, with real-looking UUIDs and API ids so one
 * id rewrite serves synthetic and real seeds alike. */
function syntheticSeed(): string {
  const uuid = (n: string) => `00000000-0000-4000-8000-${n.padStart(12, "0")}`;
  return claudeHistoryWorkload(2_000)
    .replace(/"entry-(\d+)"/g, (_, n: string) => `"${uuid(n)}"`)
    .replace(/"message-(\d+)"/g, (_, n: string) => `"msg_${n}"`)
    .replace(/"tool-(\d+)"/g, (_, n: string) => `"toolu_${n}"`);
}

function rewriteIds(text: string, copy: number): string {
  const tag = copy.toString(16).padStart(8, "0");
  return text
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g, (_, rest: string) => tag + rest)
    .replace(/\b(toolu|msg|req)_/g, (_, prefix: string) => `${prefix}_c${tag}`);
}

function describe(name: string, result: Step): string {
  const { ms, bytesRead, longestStallMs, ...details } = result;
  const extra = Object.entries(details).map(([key, value]) => `${key}=${value}`).join(" ");
  return `  ${name.padEnd(13)} ${String(ms).padStart(7)} ms  read ${(bytesRead / MIB).toFixed(1).padStart(8)} MiB  longest stall ${String(longestStallMs).padStart(6)} ms  ${extra}`;
}

function printSummary(report: Measurement): void {
  console.log(`transcript ${(report.fileBytes / GIB).toFixed(2)} GiB · peak RSS ${report.peakRssMiB} MiB · after GC heap ${report.afterGc.heapMiB} MiB, RSS ${report.afterGc.rssMiB} MiB`);
}
