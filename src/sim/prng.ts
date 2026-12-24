/**
 * 確定性偽隨機數產生器（FNV-1a 字串雜湊 + Xoshiro128**）。
 * 零外部依賴，保證相同 Seed 在不同平台與瀏覽器產出完全一致的數列。
 */
export function hashSeed(seed: string): [number, number, number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seed.length; i += 1) {
    const code = seed.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i * 31;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const mix = (x: number): number => {
    let z = x >>> 0;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  const s0 = mix(h1 ^ 0x243f6a88);
  const s1 = mix(h2 ^ 0x85a308d3);
  const s2 = mix(h1 + h2 + 0x13198a2e);
  const s3 = mix((h1 ^ (h2 << 7)) + 0x03707344);
  if ((s0 | s1 | s2 | s3) === 0) {
    return [1, 2, 3, 4];
  }
  return [s0, s1, s2, s3];
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

export class SeededPrng {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  constructor(seed: string) {
    const [a, b, c, d] = hashSeed(seed);
    this.s0 = a;
    this.s1 = b;
    this.s2 = c;
    this.s3 = d;
  }

  /** 回傳 [0, 1) 均勻分佈浮點數 */
  next(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;

    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl(this.s3, 11);

    return result / 4294967296;
  }

  nextRange(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  nextInt(minInclusive: number, maxInclusive: number): number {
    return minInclusive + Math.floor(this.next() * (maxInclusive - minInclusive + 1));
  }

  nextNormal(mean = 0, stdDev = 1): number {
    const u1 = Math.max(1e-12, this.next());
    const u2 = this.next();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return mean + z * stdDev;
  }
}
