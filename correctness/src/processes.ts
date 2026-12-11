/** ingest and sink as real child processes, so chaos can kill -9 them (tech spec §6.3). */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import type { WriteStream } from 'node:fs';

export interface ManagedProcess {
  readonly name: string;
  readonly running: boolean;
  /** Spawns the process and resolves once /health/ready answers 200. */
  start(): Promise<void>;
  /** SIGKILL: no shutdown hooks, in-flight work is cut off. */
  kill(): Promise<void>;
  /** SIGTERM and wait for the exit (graceful shutdown). */
  stop(): Promise<void>;
}

export interface ProcessOptions {
  name: string;
  entry: string;
  port: number;
  env: Record<string, string>;
  logFile: string;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

async function waitReady(port: number, child: ChildProcess, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `process exited before it was ready (${String(child.exitCode ?? child.signalCode)})`,
      );
    }
    try {
      const res = await fetch(`http://127.0.0.1:${String(port)}/health/ready`);
      if (res.status === 200) return;
    } catch {
      // Not listening yet.
    }
    await sleep(100);
  }
  throw new Error(`not ready within ${String(timeoutMs)} ms`);
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) =>
    child.once('exit', () => {
      resolve();
    }),
  );
}

export function managedProcess(options: ProcessOptions): ManagedProcess {
  let child: ChildProcess | undefined;
  let log: WriteStream | undefined;
  return {
    name: options.name,
    get running() {
      return child !== undefined && child.exitCode === null && child.signalCode === null;
    },
    async start() {
      log ??= createWriteStream(options.logFile, { flags: 'a' });
      child = spawn(process.execPath, [options.entry], {
        env: { ...process.env, ...options.env, PORT: String(options.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.pipe(log, { end: false });
      child.stderr?.pipe(log, { end: false });
      await waitReady(options.port, child);
    },
    async kill() {
      if (!child) return;
      const current = child;
      current.kill('SIGKILL');
      await exited(current);
    },
    async stop() {
      if (!child) return;
      const current = child;
      current.kill('SIGTERM');
      await exited(current);
      log?.end();
      log = undefined;
    },
  };
}
