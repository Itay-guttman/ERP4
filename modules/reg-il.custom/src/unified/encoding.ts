/**
 * ISO-8859-8 (Hebrew) encoding for the unified file (IL-R7). ASCII passes through; the Hebrew
 * letters א..ת (U+05D0..U+05EA) map to 0xE0..0xFA. Anything else becomes "?" so the byte length
 * always equals the character length (fixed-width records stay aligned).
 */
export function encodeIso88598(text: string): Buffer {
  const out = Buffer.alloc(text.length);
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if (cp < 0x80) out[i] = cp;
    else if (cp >= 0x05d0 && cp <= 0x05ea) out[i] = 0xe0 + (cp - 0x05d0);
    else out[i] = 0x3f;
  }
  return out;
}

/** Removes characters the file cannot carry (niqqud, geresh variants, control characters). */
export function sanitize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[֑-ׇ]/g, '')
    .replace(/[׳’‘]/g, "'")
    .replace(/[״“”]/g, '"')
    .replace(/[\r\n\t]/g, ' ')
    .replace(/[^\x20-\x7eא-ת]/g, '?');
}
