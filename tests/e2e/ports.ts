// Port allocation for the e2e servers each Playwright worker spawns.
//
// Ports come from the worker's `parallelIndex` (its slot, 0..workers-1),
// never from `workerIndex`: that one grows every time Playwright replaces a
// worker after a failure, so a run with a few failures walked the ports into
// whatever else listens on the machine — a developer's real `uatu hub` on
// 4700, the fixed ports of src/hub/main.integration.test.ts (4795–4799).
// A slot's replacement worker starts only after its predecessor exited, and
// every e2e server exits when the stdin pipe from its parent closes, so the
// ports are normally free again; `waitForPortsFree` covers the moment a
// force-killed predecessor's children take to notice.
//
// Both ranges sit above 10080, the highest port on the Fetch spec's
// bad-port list that WebKit and Chromium refuse to load (a range starting at
// 4173 once put a worker on 4190), and below macOS's ephemeral range (49152).
// UATU_E2E_BASE_PORT / UATU_E2E_HUB_BASE_PORT move them, e.g. to run two
// suites side by side. A run takes `workers` harness ports and 10 × `workers`
// hub ports, and the worker count follows the machine's cores
// (scripts/test-workers.ts), so space the bases for the largest count either
// run uses (e.g. 28600 / 29600 against the defaults), or pin
// UATU_TEST_WORKERS. checkPortLayout guards one run's ranges, not another's.

import { readFileSync } from "node:fs";
import net from "node:net";

// The worker harness (fixtures.ts) takes one port per slot.
export const BASE_PORT = Number.parseInt(process.env.UATU_E2E_BASE_PORT ?? "20000", 10);
// A hub worker (hub-fixtures.ts) takes a block per slot: the hub, then its
// children on consecutive ports.
export const HUB_BASE_PORT = Number.parseInt(process.env.UATU_E2E_HUB_BASE_PORT ?? "21000", 10);
// With the defaults the harness family (20000 + slot) stays below the hub
// family (21000 + 10 × slot) for any worker count under 1000.
export const HUB_PORTS_PER_WORKER = 10;
// Each worker's slot and Playwright's resolved worker count (`workerInfo`:
// `config.workers` already reflects --workers and --debug).
type WorkerSlot = { parallelIndex: number; config: { workers: number } };

export function workerServerPort(slot: WorkerSlot): number {
  checkPortLayout(slot.config.workers);
  return BASE_PORT + slot.parallelIndex;
}

export function hubPortBlock(slot: WorkerSlot): { hubPort: number; end: number } {
  checkPortLayout(slot.config.workers);
  const hubPort = HUB_BASE_PORT + slot.parallelIndex * HUB_PORTS_PER_WORKER;
  return { hubPort, end: hubPort + HUB_PORTS_PER_WORKER };
}

// Throws unless `workers` slots fit: the harness and hub ranges disjoint,
// above the browser-blocked ports, and below the ephemeral range, where the
// OS hands out ports of its own. More workers lengthen both ranges, so bases
// that fit four workers may not fit eight.
export function checkPortLayout(
  workers: number,
  basePort = BASE_PORT,
  hubBasePort = HUB_BASE_PORT,
  ephemeralStart = ephemeralPortStart(),
): void {
  const harnessEnd = basePort + workers;
  const hubEnd = hubBasePort + workers * HUB_PORTS_PER_WORKER;
  const overlap = basePort < hubEnd && hubBasePort < harnessEnd;
  const problem = overlap ? "overlap"
    : Math.min(basePort, hubBasePort) <= BLOCKED_PORT_MAX ? `include browser-blocked ports at or below ${BLOCKED_PORT_MAX}`
    : Math.max(harnessEnd, hubEnd) > ephemeralStart ? `reach the ephemeral range at ${ephemeralStart}`
    : undefined;
  if (!problem) return;
  throw new Error(
    `${workers} e2e workers need ports ${basePort}–${harnessEnd - 1} and ${hubBasePort}–${hubEnd - 1}, which ${problem}` +
      "; lower UATU_TEST_WORKERS or --workers, or move UATU_E2E_BASE_PORT / UATU_E2E_HUB_BASE_PORT",
  );
}

// The highest port on the Fetch spec's bad-port list.
const BLOCKED_PORT_MAX = 10080;

// Linux reports its range in /proc (default from 32768); macOS and Windows
// start at 49152. An unreadable or odd answer falls back to Linux's default.
export function ephemeralPortStart(
  platform: string = process.platform,
  read: () => string = () => readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8"),
): number {
  if (platform !== "linux") return 49152;
  try {
    const start = Number.parseInt(read(), 10);
    return start > 0 ? start : 32768;
  } catch {
    return 32768;
  }
}

const PORT_WAIT_MS = 15_000;

// Resolves once nothing accepts connections on any of `ports` at 127.0.0.1;
// rejects, naming the port, if one stays taken for PORT_WAIT_MS.
export async function waitForPortsFree(ports: number[]): Promise<void> {
  const deadline = Date.now() + PORT_WAIT_MS;
  for (const port of ports) {
    while (await isListening(port)) {
      if (Date.now() >= deadline) {
        throw new Error(
          `e2e port ${port} is still in use after ${PORT_WAIT_MS / 1000}s — another process holds it; ` +
            "set UATU_E2E_BASE_PORT / UATU_E2E_HUB_BASE_PORT to move the e2e port ranges",
        );
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
}

function isListening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}
