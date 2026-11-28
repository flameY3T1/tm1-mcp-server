/**
 * TM1 name identity. The server treats `Total Year`, `totalyear` and
 * `TOTAL YEAR` as one object: names are compared without case and without
 * spaces. A client-side lookup against server names has to key on this, not on
 * `toLowerCase()` alone.
 */
export const tm1NameKey = (name: string): string =>
  name.toLowerCase().replace(/ /g, "");

export const tm1NameEquals = (a: string, b: string): boolean =>
  tm1NameKey(a) === tm1NameKey(b);

/**
 * A datasource or `}Dimensions` name in TM1's `Dim:Hier` form, split; a bare
 * `Dim` names its same-named default hierarchy.
 */
export function splitDimensionHierarchy(name: string): {
  dimension: string;
  hierarchy: string;
} {
  const i = name.indexOf(":");
  return i < 0
    ? { dimension: name, hierarchy: name }
    : { dimension: name.slice(0, i), hierarchy: name.slice(i + 1) };
}
