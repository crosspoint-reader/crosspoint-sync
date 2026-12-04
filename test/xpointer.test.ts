import { describe, expect, it } from 'vitest';
import { compareXPointers } from '../src/models/xpointer.js';

describe('compareXPointers', () => {
  const p = (s: string) => `/body/DocFragment[${s}`;
  it('orders by spine item first', () => {
    expect(compareXPointers(p('4]/body/p[1]/text().0'), p('3]/body/p[90]/text().5'))).toBeGreaterThan(0);
    expect(compareXPointers(p('3]/body'), p('12]/body/div/p[2]'))).toBeLessThan(0);
  });
  it('orders nodes and text offsets inside one spine item', () => {
    expect(compareXPointers(p('5]/body/div/p[12]/text().40'), p('5]/body/div/p[3]/text().900'))).toBeGreaterThan(0);
    expect(compareXPointers(p('5]/body/div/p[3]/text().40'), p('5]/body/div/p[3]/text().12'))).toBeGreaterThan(0);
    expect(compareXPointers(p('5]/body/div/p[3]/text()[2].0'), p('5]/body/div/p[3]/text().80'))).toBeGreaterThan(0);
    expect(compareXPointers(p('5]/body/div/p[3]/text().40'), p('5]/body/div/p[3]/text().40'))).toBe(0);
  });
  it('gives no order when the book is needed or the value is not an XPointer', () => {
    expect(compareXPointers(p('5]/body/h2/text().4'), p('5]/body/p[3]/text().0'))).toBeNull();
    expect(compareXPointers(p('5]/body/div/p[3]'), p('5]/body/div/p[3]/text().40'))).toBeNull();
    expect(compareXPointers(p('5]/body'), p('5]/body/div/p[3]/text().40'))).toBeNull();
    expect(compareXPointers('57', '60')).toBeNull();
    expect(compareXPointers('at-0.4', p('2]/body'))).toBeNull();
  });
});
