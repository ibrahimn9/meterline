import { decimal, Decimal } from './decimal.ts';

declare const quantityBrand: unique symbol;

/** A usage quantity: an exact decimal, possibly negative before flooring (BR-22). */
export type Quantity = Decimal & { readonly [quantityBrand]: true };

export function quantity(text: string): Quantity {
  return decimal(text) as Quantity;
}

export function toQuantity(value: Decimal): Quantity {
  return value as Quantity;
}

/** max(0, q): a negative period total bills nothing (BR-22, LLD 4 §2.2). */
export function nonNegative(value: Quantity): Quantity {
  return (value.isNegative() && !value.isZero() ? new Decimal(0) : value) as Quantity;
}
