import type { KafkaJS } from '@confluentinc/kafka-javascript';
import type { Logger } from '@meterline/observability';

/**
 * Routes the client's log lines (librdkafka connection errors and the like) to pino instead of
 * the console. Levels are filtered by the pino logger, so the client logs everything it has.
 */
export function kafkaLogger(logger: Logger): KafkaJS.Logger {
  const child = logger.child({ component: 'kafka' });
  const adapter: KafkaJS.Logger = {
    debug: (message, extra) => {
      child.debug(extra ?? {}, message);
    },
    info: (message, extra) => {
      child.info(extra ?? {}, message);
    },
    warn: (message, extra) => {
      child.warn(extra ?? {}, message);
    },
    error: (message, extra) => {
      child.error(extra ?? {}, message);
    },
    namespace: () => adapter,
    setLogLevel: () => undefined,
  };
  return adapter;
}
