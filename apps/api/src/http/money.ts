import { fromMinorUnits } from '@meterline/domain';
import type { Cents } from '@meterline/domain';

/** "92.00": two decimals, as LLD 6 §1 formats money. */
export function euros(cents: Cents): string {
  return fromMinorUnits(cents, 'EUR').amount.toFixed(2);
}
