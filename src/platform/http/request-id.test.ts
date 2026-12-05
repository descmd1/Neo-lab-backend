import { describe, expect, it } from 'vitest';
import { resolveRequestId } from './request-id.js';

describe('resolveRequestId', () => {
  it('keeps a safe caller-supplied id', () => {
    expect(resolveRequestId('abc-123_DEF.456')).toBe('abc-123_DEF.456');
  });

  it.each([
    undefined,
    '',
    'short',
    'has spaces in it',
    'new\nline-injection',
    'a'.repeat(129),
    '<script>alert(1)</script>',
  ])('mints a fresh UUID instead of %j', (bad) => {
    expect(resolveRequestId(bad)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
  });

  it('uses the first value when a header is repeated', () => {
    expect(resolveRequestId(['first-request-id', 'second-request-id'])).toBe('first-request-id');
  });
});
