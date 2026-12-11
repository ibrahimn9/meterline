import { insertEvents, insertRejections } from '@meterline/clickhouse';
import type { ClickHouseClient } from '@meterline/clickhouse';
import type { Db } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import { SINK_GROUP, SINK_REJECTIONS_GROUP, startBatchConsumer, TOPICS } from '@meterline/log';
import type { BatchConsumer, LogProducer } from '@meterline/log';
import type { Logger } from '@meterline/observability';

import { createEventSink } from './event-sink.ts';
import { createRejectionSink } from './rejection-sink.ts';

export interface SinkParts {
  db: Db;
  clickhouse: ClickHouseClient;
  /** Producer for the dead-letter topic. */
  producer: LogProducer;
  logger: Logger;
  clock: Clock;
  brokers: string;
  maxBatchSize: number;
  maxWaitMs: number;
  /** Overridable so tests can use their own topics and groups. */
  topics?: { events: string; rejections: string; deadLetters: string };
  groups?: { events: string; rejections: string };
  sleep?: (ms: number) => Promise<void>;
}

export interface RunningSink {
  /** Tech spec §5: ready = consumers joined + PostgreSQL + ClickHouse. */
  ready(): Promise<boolean>;
  /** Stops both consumers; a batch in progress finishes (and commits) first. */
  stop(): Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export async function startSink(parts: SinkParts): Promise<RunningSink> {
  const topics = parts.topics ?? {
    events: TOPICS.eventsRaw,
    rejections: TOPICS.ingestRejections,
    deadLetters: TOPICS.eventsDlq,
  };
  const groups = parts.groups ?? { events: SINK_GROUP, rejections: SINK_REJECTIONS_GROUP };
  const sleep = parts.sleep ?? defaultSleep;
  const storeRejections = (rows: Parameters<typeof insertRejections>[1]) =>
    insertRejections(parts.clickhouse, rows);

  const consumers: BatchConsumer[] = [];
  try {
    consumers.push(
      await startBatchConsumer({
        brokers: parts.brokers,
        clientId: 'sink',
        groupId: groups.events,
        topic: topics.events,
        logger: parts.logger,
        maxBatchSize: parts.maxBatchSize,
        maxWaitMs: parts.maxWaitMs,
        handle: createEventSink({
          db: parts.db,
          insertEvents: (rows, token) => insertEvents(parts.clickhouse, rows, token),
          insertRejections: storeRejections,
          sendDeadLetters: (messages) => parts.producer.send(topics.deadLetters, messages),
          logger: parts.logger,
          clock: parts.clock,
          sleep,
        }),
      }),
    );
    consumers.push(
      await startBatchConsumer({
        brokers: parts.brokers,
        clientId: 'sink-rejections',
        groupId: groups.rejections,
        topic: topics.rejections,
        logger: parts.logger,
        maxBatchSize: parts.maxBatchSize,
        maxWaitMs: parts.maxWaitMs,
        handle: createRejectionSink({
          insertRejections: storeRejections,
          logger: parts.logger,
          sleep,
        }),
      }),
    );
  } catch (error) {
    await Promise.allSettled(consumers.map((c) => c.stop()));
    throw error;
  }

  let stopped = false;
  return {
    async ready() {
      if (stopped) return false;
      try {
        await parts.db.withSinkTx((tx) => tx.query('SELECT 1'));
        const ping = await parts.clickhouse.ping();
        return ping.success;
      } catch {
        return false;
      }
    },
    async stop() {
      stopped = true;
      await Promise.all(consumers.map((c) => c.stop()));
    },
  };
}
