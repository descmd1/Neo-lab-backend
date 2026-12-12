import { describe, expect, it } from 'vitest';
import { CSV_BOM, csvCell, csvLine, neutraliseFormula, raw } from './csv.js';

describe('csv cells', () => {
  it('quotes commas, quotes, newlines and carriage returns', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
  });
  it('keeps Unicode, including Afro food names, untouched', () => {
    expect(csvCell('Ọbẹ̀ ẹ̀gúsí')).toBe('Ọbẹ̀ ẹ̀gúsí');
    expect(csvCell('Ṣọ̀kọ́ — ₦ £ €')).toBe('Ṣọ̀kọ́ — ₦ £ €');
    expect(csvCell('猫 🍲')).toBe('猫 🍲');
  });
  it('renders empty for null and undefined, plain digits for numbers', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(12.5)).toBe('12.5');
    expect(csvCell(-3)).toBe('-3');
    expect(csvCell(Number.NaN)).toBe('');
  });
  it('writes a line with CRLF', () => {
    expect(csvLine(['a', 1, null, 'b,c'])).toBe('a,1,,"b,c"\r\n');
  });
  it('starts the file with a byte-order mark so Excel reads UTF-8', () => {
    expect(CSV_BOM).toBe('﻿');
  });
});

describe('spreadsheet formula injection', () => {
  const risky = [
    '=1+1',
    '+1+1',
    '-1+1',
    '@SUM(A1)',
    '=HYPERLINK("http://evil","x")',
    '\t=1',
    '\r=1',
    '  =1+1',
    '＝1+1',
    "+cmd|' /C calc'!A0",
  ];
  it.each(risky)('neutralises %j with a leading apostrophe', (v) => {
    expect(neutraliseFormula(v).startsWith("'")).toBe(true);
    expect(csvCell(v)).toContain("'");
    expect(csvCell(v).replace(/^"/, '').startsWith("'")).toBe(true);
  });
  it('leaves harmless text alone', () => {
    for (const v of ['Rice', 'a=b', '1+1', 'x-ray', 'user@example.com', '']) {
      expect(neutraliseFormula(v)).toBe(v);
    }
  });
  it('does not touch server-formatted figures (a negative amount is not a formula)', () => {
    expect(csvCell(raw('-12.50'))).toBe('-12.50');
    expect(csvCell(-12.5)).toBe('-12.5');
  });
  it('guards text that also needs quoting', () => {
    expect(csvCell('=a,b')).toBe('"\'=a,b"');
  });
});
