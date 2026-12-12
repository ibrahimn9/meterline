/** Starts graphile-worker with the task list and crontab (tech spec §5); shared by main and tests. */
import { Logger as GraphileLogger, run } from 'graphile-worker';
import type { LogFunctionFactory, Runner } from 'graphile-worker';

import { createTaskList, CRONTAB } from './tasks.ts';
import type { TaskDeps } from './tasks.ts';

export interface WorkerOptions {
  /** meterline_system login (DATABASE_SYSTEM_URL): works the job tables (ADR-020). */
  systemUrl: string;
  concurrency?: number;
  /** Tests run jobs on demand and leave the crontab out. */
  crontab?: string;
  pollIntervalMs?: number;
}

/** graphile-worker's own log lines, through the service logger (and its redaction). */
function graphileLogger(logger: TaskDeps['logger']) {
  const factory: LogFunctionFactory = (scope) => (level, message, meta) => {
    const fields = {
      scope: { label: scope.label, jobId: scope.jobId, task: scope.taskIdentifier },
      meta,
    };
    if (level === 'error') logger.error(fields, message);
    else if (level === 'warning') logger.warn(fields, message);
    else if (level === 'info') logger.info(fields, message);
    else logger.debug(fields, message);
  };
  return new GraphileLogger(factory);
}

export async function startWorker(deps: TaskDeps, options: WorkerOptions): Promise<Runner> {
  return run({
    connectionString: options.systemUrl,
    concurrency: options.concurrency ?? 4,
    taskList: createTaskList(deps),
    crontab: options.crontab ?? CRONTAB,
    noHandleSignals: true,
    pollInterval: options.pollIntervalMs ?? 2000,
    logger: graphileLogger(deps.logger),
  });
}
