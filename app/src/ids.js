// Browsers offer crypto.randomUUID and crypto.subtle only on https, and a self-hosted server may be on http.

export const uuid = () => crypto.randomUUID?.() ?? '10000000-1000-4000-8000-100000000000'.replace(/[018]/g,
  c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16))

// The first 32 bits of the fraction of the roots of the first 64 primes, as SHA-256 wants them.
const primes = []
for (let n = 2; primes.length < 64; n++) if (primes.every(p => n % p)) primes.push(n)
const fraction = x => (x - Math.floor(x)) * 2 ** 32 | 0
const K = primes.map(p => fraction(Math.cbrt(p)))
const H = primes.slice(0, 8).map(p => fraction(Math.sqrt(p)))
const rotate = (x, n) => x >>> n | x << 32 - n

/** SHA-256 of a text as hex. */
export function sha256(text) {
  const bytes = new TextEncoder().encode(text)
  const data = new DataView(new ArrayBuffer((bytes.length + 72 >> 6) * 64))
  new Uint8Array(data.buffer).set(bytes)
  data.setUint8(bytes.length, 0x80)
  data.setUint32(data.byteLength - 4, bytes.length * 8)
  const hash = [...H]
  for (let start = 0; start < data.byteLength; start += 64) {
    const w = []
    let [a, b, c, d, e, f, g, h] = hash
    for (let i = 0; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2]
      w[i] = i < 16 ? data.getInt32(start + i * 4)
        : w[i - 16] + w[i - 7] + (rotate(x, 7) ^ rotate(x, 18) ^ x >>> 3) + (rotate(y, 17) ^ rotate(y, 19) ^ y >>> 10) | 0
      const t = h + K[i] + w[i] + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + (e & f ^ ~e & g)
      const u = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + (a & b ^ a & c ^ b & c)
      ;[a, b, c, d, e, f, g, h] = [t + u | 0, a, b, c, d + t | 0, e, f, g]
    }
    ;[a, b, c, d, e, f, g, h].forEach((v, i) => { hash[i] = hash[i] + v | 0 })
  }
  return hash.map(v => (v >>> 0).toString(16).padStart(8, '0')).join('')
}
