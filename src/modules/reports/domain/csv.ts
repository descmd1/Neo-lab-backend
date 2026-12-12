/**
 * CSV writing for the exports (Prompt 8). RFC 4180 quoting, UTF-8 with a byte-order mark so Excel
 * reads Afro food names and currency symbols correctly, CRLF line ends, and protection against
 * spreadsheet formula injection.
 *
 * A cell is one of: a string (untrusted text, escaped and guarded), a number or null, or a
 * `CsvRaw` (a figure formatted by this server: a money amount, a date, a quantity). Only the
 * server creates a CsvRaw, so a user's text can never skip the guard.
 */
export class CsvRaw {
  constructor(readonly text: string) {}
}

export const raw = (text: string): CsvRaw => new CsvRaw(text);
export type CsvCell = string | number | null | undefined | CsvRaw;

export const CSV_BOM = '﻿';

// '=' '+' '-' '@', tab, carriage return and their full-width forms start a formula in Excel,
// LibreOffice and Google Sheets, also after leading spaces
const FORMULA_START = /^[\s]*[=+\-@\t\r＝＋－＠]/u;

/** Makes text safe to open in a spreadsheet: a risky start gets a leading apostrophe. */
export function neutraliseFormula(s: string): string {
  return FORMULA_START.test(s) ? `'${s}` : s;
}

function quote(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvCell(v: CsvCell): string {
  if (v === null || v === undefined) return '';
  if (v instanceof CsvRaw) return quote(v.text);
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  return quote(neutraliseFormula(v));
}

export function csvLine(cells: readonly CsvCell[]): string {
  return cells.map(csvCell).join(',') + '\r\n';
}
