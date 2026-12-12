// @meterline/domain is pure: no I/O, no clock, no imports beyond itself and decimal.js
// (tech spec §2, NFR-MNT-01). Time enters as values, read by the apps from a Clock.
export type { Clock } from './clock.ts';
export { DomainError } from './errors.ts';
export * from './money/index.ts';
export * from './periods/index.ts';
export * from './pricing/index.ts';
export * from './billing/index.ts';
