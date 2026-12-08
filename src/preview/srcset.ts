// The URLs of a `srcset`'s eligible image candidates, in order, after the
// HTML standard's srcset parsing algorithm ("parse a srcset attribute"): a
// URL runs to the next whitespace and may hold commas, a trailing comma ends
// its candidate with no descriptors, and descriptors are split on whitespace
// outside parentheses until a comma. A candidate is eligible with no
// descriptor, one positive integer width (`480w`), or one positive density
// (`2x`); any other descriptor drops that candidate, and only that one.
// Height descriptors and sizes are not this module's concern: a candidate
// that has one is dropped, as a picture with no usable candidate stays plain.
export function srcsetCandidateUrls(srcset: string): string[] {
  const urls: string[] = [];
  let position = 0;
  const at = (offset = 0) => srcset[position + offset];
  const isSpace = (char: string | undefined) => char !== undefined && /[\t\n\f\r ]/.test(char);
  while (position < srcset.length) {
    while (isSpace(at()) || at() === ",") position += 1;
    if (position >= srcset.length) break;
    const start = position;
    while (position < srcset.length && !isSpace(at())) position += 1;
    let url = srcset.slice(start, position);
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
      if (url) urls.push(url);
      continue;
    }
    const descriptors = readDescriptors();
    if (eligible(descriptors)) urls.push(url);
  }
  return urls;

  // Descriptors up to the comma that ends the candidate, or the end.
  function readDescriptors(): string[] {
    const descriptors: string[] = [];
    let current = "";
    let inParens = false;
    while (isSpace(at())) position += 1;
    for (; position < srcset.length; position += 1) {
      const char = at()!;
      if (inParens) {
        current += char;
        if (char === ")") inParens = false;
      } else if (isSpace(char)) {
        if (current) descriptors.push(current);
        current = "";
      } else if (char === ",") {
        position += 1;
        break;
      } else {
        current += char;
        if (char === "(") inParens = true;
      }
    }
    if (current) descriptors.push(current);
    return descriptors;
  }
}

function eligible(descriptors: string[]): boolean {
  if (descriptors.length === 0) return true;
  if (descriptors.length > 1) return false;
  const descriptor = descriptors[0]!;
  const value = descriptor.slice(0, -1);
  if (/^\d+w$/.test(descriptor)) return positive(Number(value));
  if (/x$/.test(descriptor) && VALID_FLOAT.test(value)) return positive(Number(value));
  return false;
}

// A finite number above zero: `1e999x` overflows to Infinity, `1e-999x`
// underflows to zero, and neither is a density the browser uses.
function positive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

// The standard's valid floating-point number.
const VALID_FLOAT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
