import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { productBulkSchema, PRODUCTS_BULK_MAX } from '../../src/modules/inventory/schemas.js';

const product = () => ({
  id: randomUUID(),
  name: 'Rice',
  category: '',
  reorderLevelBase: 0,
  isFavourite: false,
  units: [
    {
      id: randomUUID(),
      name: 'kg',
      factor: 1,
      isBase: true,
      isDefaultSale: true,
      allowFraction: true,
    },
  ],
});
const valid = (products: unknown[]) => productBulkSchema.safeParse({ products }).success;

describe('productBulkSchema', () => {
  it('takes 1 to 100 products', () => {
    expect(PRODUCTS_BULK_MAX).toBe(100);
    expect(valid([product()])).toBe(true);
    expect(valid(Array.from({ length: 100 }, product))).toBe(true);
    expect(valid([])).toBe(false);
    expect(valid(Array.from({ length: 101 }, product))).toBe(false);
  });

  it('refuses a repeated product id or unit id, whatever its letter case', () => {
    const a = product();
    expect(valid([a, { ...product(), id: a.id.toUpperCase() }])).toBe(false);
    expect(valid([a, { ...product(), units: a.units }])).toBe(false);
  });

  it('requires an id and a base unit for every product', () => {
    expect(valid([{ ...product(), id: undefined }])).toBe(false);
    expect(valid([{ ...product(), units: [] }])).toBe(false);
  });
});
