// The bytes of a .cpfont with one style and no letters (vendor/build.js).
export const emptyCpfont = [...new TextEncoder().encode('CPFONT'), 0, 0, 4, 0, 1, 0, 1, ...Array(19).fill(0), ...Array(24).fill(0), 64, ...Array(7).fill(0)]
