/**
 * How the viewport shows lengths and angles (Measure results, Section offset).
 *
 * The model is always in millimetres. To show another unit system, set `viewer.lengths` to a different
 * `LengthFormat` (for example one built from the document's unit setting); the Measure and Section panels
 * read it every time they draw, so nothing else needs to change.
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

export const formatAngle = (deg: number) => `${trim(deg, 2)}°`;
