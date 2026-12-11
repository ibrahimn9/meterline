// TODO(M3): generate the OpenAPI document from these schemas when apps/api adds the management API.
export {
  checkEvent,
  customerExternalIdSchema,
  INGEST_LIMITS,
  metricCodeSchema,
  readBatch,
  REJECTION_REASONS,
  transactionIdSchema,
} from './events.ts';
export type {
  CheckedEvent,
  EventCheck,
  EventProblem,
  EventRejection,
  IngestResponse,
  RejectionReason,
} from './events.ts';
export { ingestProblem, INGEST_ERRORS } from './problem.ts';
export type { IngestErrorCode, ProblemDetails } from './problem.ts';
export { checkEnvelope, envelopeV1Schema, toEnvelope } from './envelope.ts';
export type { EnvelopeV1 } from './envelope.ts';
export { REJECTION_SAMPLE_BYTES, rejectionRecordV1Schema, rejectionSample } from './rejections.ts';
export type { RejectionRecordV1, SinkRejectionReason } from './rejections.ts';
export {
  exceedsDepth,
  isJsonObject,
  isRawJson,
  parseJsonKeepingNumbers,
  truncateUtf8,
  utf8Length,
} from './json.ts';
export type { RawJson } from './json.ts';
