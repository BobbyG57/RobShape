import { getUnits, MM_PER, showLength } from '../model/units';

/**
 * How the viewport shows lengths and angles (Measure results, Section offset).
 *
 * The model is always in millimetres. By default `viewer.lengths` follows the document unit
 * (src/model/units.ts); set it to another `LengthFormat` to override.
 */
export interface LengthFormat {
  /** unit label shown next to inputs, e.g. "mm" */
  unit: string;
  /** mm -> display text with unit, e.g. "12.70 mm" or "1' 2.5\"" */
  format(mm: number): string;
  /** mm -> bare number in the display unit (for input fields) */
  toUnit(mm: number): number;
  /** a typed number in the display unit -> mm */
  fromUnit(v: number): number;
}

const trim = (v: number, digits: number) => {
  const s = v.toFixed(digits);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};

export const MILLIMETRES: LengthFormat = {
  unit: 'mm',
  format: (mm) => `${trim(mm, 3)} mm`,
  toUnit: (mm) => mm,
  fromUnit: (v) => v,
};

/** The open document's unit (mm, in or ft), read at each call. */
export const DOCUMENT_UNITS: LengthFormat = {
  get unit() {
    return getUnits();
  },
  format: (mm) => showLength(mm),
  toUnit: (mm) => mm / MM_PER[getUnits()],
  fromUnit: (v) => v * MM_PER[getUnits()],
};

export const formatAngle = (deg: number) => `${trim(deg, 2)}°`;
