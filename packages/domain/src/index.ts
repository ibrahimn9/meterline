// @meterline/domain is pure: no I/O, no clock, no imports beyond itself and decimal.js
// (tech spec §2, NFR-MNT-01). Time enters through a Clock interface when periods arrive (M3).
export { DomainError } from './errors.ts';
export * from './money/index.ts';
