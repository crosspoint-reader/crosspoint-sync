/**
 * Orders two KOReader-style XPointers (`/body/DocFragment[3]/body/div/p[12]/text().40`)
 * by where they sit in the book.
 *
 * Percentages can't be compared across readers: KOReader divides its own page
 * number by its own page count, CrossPoint divides by EPUB bytes, so the same
 * sentence can be 16% on one and 20% on the other. The XPointer names the spine
 * item and node, which both readers resolve the same way.
 *
 * Returns a negative number when `a` is earlier, positive when later, 0 when the
 * same, and null when the two can't be ordered without the book (not XPointers,
 * siblings with different element names in the same spine item, or one inside
 * the other).
 */
export function compareXPointers(a: string, b: string): number | null {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  if (pa.fragment !== pb.fragment) return pa.fragment - pb.fragment;
  const n = Math.min(pa.steps.length, pb.steps.length);
  for (let i = 0; i < n; i++) {
    const sa = pa.steps[i];
    const sb = pb.steps[i];
    if (sa.name !== sb.name) return null;
    if (sa.index !== sb.index) return sa.index - sb.index;
  }
  // One contains the other. A reader that saved only the element (a CrossPoint
  // fallback names just the paragraph) may be anywhere inside it.
  if (pa.steps.length !== pb.steps.length) return null;
  return pa.offset - pb.offset;
}

interface Step { name: string; index: number }

function parse(xp: string): { fragment: number; steps: Step[]; offset: number } | null {
  const m = /^\/body(?:\[1\])?\/DocFragment(?:\[(\d+)\])?(\/[^.]*)?(?:\.(\d+))?$/.exec(xp.trim());
  if (!m) return null;
  const steps: Step[] = [];
  for (const part of (m[2] ?? '').split('/').filter(Boolean)) {
    const s = /^([A-Za-z_][\w.-]*(?:\(\))?)(?:\[(\d+)\])?$/.exec(part);
    if (!s) return null;
    steps.push({ name: s[1], index: s[2] ? Number(s[2]) : 1 });
  }
  return { fragment: m[1] ? Number(m[1]) : 1, steps, offset: m[3] ? Number(m[3]) : 0 };
}
