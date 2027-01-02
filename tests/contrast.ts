// WCAG contrast of the stylesheet's own colours, for the tests that hold them.

/** The two values of a `--name: light-dark(#light, #dark)` token. */
export function lightDark(css: string, name: string): [string, string] {
  const match = css.match(new RegExp(`--${name}: light-dark\\((#[0-9a-fA-F]{6}), (#[0-9a-fA-F]{6})\\)`));
  if (!match) throw new Error(`no light-dark token --${name}`);
  return [match[1]!, match[2]!];
}

function luminance(hex: string): number {
  const channel = (value: number) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [1, 3, 5].map(at => channel(Number.parseInt(hex.slice(at, at + 2), 16) / 255));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}
