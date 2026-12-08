// The REAL CLI, run from source as `uatu serve` on a throwaway Git workspace,
// for suites that test what only it serves (the base-path relocation, Bun's
// dev bundle) rather than the e2e harness server. Such a suite owns its server
// child, so it imports from @playwright/test directly instead of the worker
// fixture (see ARCHITECTURE.md, "Add an e2e test").

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createReadyLineScanner } from "../../src/session-contract/spawn";

export type RealCliOptions = {
  // The temporary directory's name prefix, so a leftover says whose it is.
  name: string;
  // The workspace's files, by path relative to its root.
  files: Record<string, string>;
  // Which client bundle the session serves. With no `development` key at its
  // Bun.serve call, a source run serves Bun's dev bundle (HMR socket, /_bun/
  // asset refs) unless NODE_ENV is production, which serves the chunked
  // bundle the binary ships.
  bundle: "production" | "dev";
  // Further `serve` arguments, such as `--base-path`.
  args?: string[];
};

export type RealCli = {
  // The session URL the CLI printed on its ready line.
  url: string;
  // Stop the CLI (SIGTERM, then SIGKILL after 2 s) and remove the workspace.
  stop(): Promise<void>;
};

export async function startRealCli(options: RealCliOptions): Promise<RealCli> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), `${options.name}-`));
  execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
  for (const [file, content] of Object.entries(options.files)) await writeFile(path.join(workspace, file), content);

  const env = { ...process.env };
  if (options.bundle === "production") env.NODE_ENV = "production";
  else delete env.NODE_ENV;
  const child = spawn(
    "bun",
    ["run", "src/cli.ts", "serve", workspace, "--no-open", "--no-watchdog", "--port", "0", ...(options.args ?? [])],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const stop = async () => {
    await stopChild(child);
    await rm(workspace, { recursive: true, force: true });
  };

  try {
    const url = await readyUrl(child);
    return { url, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function readyUrl(child: ChildProcess): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("uatu serve did not print a URL within 30s")), 30_000);
    const scanner = createReadyLineScanner();
    child.stdout!.on("data", (chunk: Buffer) => {
      const ready = scanner.push(chunk.toString());
      if (ready) {
        clearTimeout(timeout);
        resolve(ready.text);
      }
    });
    child.on("error", reject);
    child.on("exit", code => {
      clearTimeout(timeout);
      reject(new Error(`uatu serve exited early (code ${code})`));
    });
  });
}

// Stop a spawned server: SIGTERM, then SIGKILL if it has not exited after
// `graceMs` (2 s by default). The one teardown for the real-CLI runs, the e2e
// server fixture and the hub fixture.
export function stopChild(child: ChildProcess, graceMs = 2_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>(resolve => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, graceMs);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
    child.kill("SIGTERM");
  });
}
