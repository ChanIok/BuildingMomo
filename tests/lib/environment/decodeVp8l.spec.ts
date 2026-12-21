import { describe, expect, it } from 'vitest'
import { decodeVp8lRgba } from '@/lib/environment/decodeVp8l'

class BitWriter {
  private readonly bits: number[] = []

  push(val: number, count: number) {
    for (let i = 0; i < count; i++) {
      this.bits.push((val >>> i) & 1)
    }
  }

  pushSimple1(sym: number) {
    this.push(1, 1) // simple code
    this.push(0, 1) // 1 symbol
    this.push(1, 1) // 8-bit first symbol
    this.push(sym, 8)
  }

  pushSimple2(sym0: number, sym1: number) {
    this.push(1, 1) // simple code
    this.push(1, 1) // 2 symbols
    this.push(1, 1) // 8-bit first symbol
    this.push(sym0, 8)
    this.push(sym1, 8)
  }

  toVp8lWebp(): Uint8Array {
    const payloadLen = 1 + Math.ceil(this.bits.length / 8)
    const riffLen = 4 + 8 + ((payloadLen + 1) & ~1)
    const buf = new Uint8Array(8 + riffLen)
    buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
    new DataView(buf.buffer).setUint32(4, riffLen, true)
    buf.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c], 8) // WEBPVP8L
    new DataView(buf.buffer).setUint32(16, payloadLen, true)
    buf[20] = 0x2f
    for (let i = 0; i < this.bits.length; i++) {
      if (this.bits[i]) buf[21 + (i >>> 3)]! |= 1 << (i & 7)
    }
    return buf
  }
}

function writeVp8lHeader(bw: BitWriter, width: number, height: number, alphaIsUsed: boolean) {
  bw.push(width - 1, 14)
  bw.push(height - 1, 14)
  bw.push(alphaIsUsed ? 1 : 0, 1)
  bw.push(0, 3) // version = 0
}

function writeSingleModePredictorTransform(bw: BitWriter, mode: number) {
  bw.push(1, 1) // has transform
  bw.push(0, 2) // kind = 0 (Predictor)
  bw.push(0, 3) // sizeBits = 0 + 2 = 2 (single 4x4 block covers 2x2 image)
  bw.push(0, 1) // sub-image: no color cache
  // Sub-image encodes 1 pixel with G = mode, R = B = A = 0, Dist = 0
  for (const sym of [mode, 0, 0, 0, 0]) {
    bw.pushSimple1(sym)
  }
}

describe('decodeVp8lRgba', () => {
  it('decodes simple 1-symbol lossless WebP streams without browser Canvas APIs', () => {
    const bw = new BitWriter()
    writeVp8lHeader(bw, 2, 2, false)
    bw.push(0, 1) // no transforms
    bw.push(0, 1) // no color cache
    bw.push(0, 1) // no meta-huffman
    for (const sym of [44, 128, 200, 255, 0]) {
      bw.pushSimple1(sym)
    }

    const decoded = decodeVp8lRgba(bw.toVp8lWebp())
    expect(decoded).not.toBeNull()
    expect(decoded!.width).toBe(2)
    expect(decoded!.height).toBe(2)
    expect(Array.from(decoded!.data)).toEqual([
      128, 44, 200, 255, 128, 44, 200, 255, 128, 44, 200, 255, 128, 44, 200, 255,
    ])
  })

  it('assigns canonical bit 0 to min(s0, s1) and bit 1 to max(s0, s1) for simple 2-symbol codes even when s0 > s1', () => {
    // 2x1 image: Green uses simple 2-symbol code with sym0=200 > sym1=10.
    // RFC 9649 canonical ordering maps bit 0 -> 10 and bit 1 -> 200.
    // Red uses duplicate sym0=sym1=77 (treated as 1-symbol, consuming 0 bits).
    const bw = new BitWriter()
    writeVp8lHeader(bw, 2, 1, false)
    bw.push(0, 1) // no transforms
    bw.push(0, 1) // no color cache
    bw.push(0, 1) // no meta-huffman
    bw.pushSimple2(200, 10) // G: bit 0 -> 10, bit 1 -> 200
    bw.pushSimple2(77, 77) // R: duplicate -> constant 77 (0 bits)
    bw.pushSimple1(33) // B: constant 33
    bw.pushSimple1(255) // A: constant 255
    bw.pushSimple1(0) // Dist
    // Pixel 0: G bit 0 (10); Pixel 1: G bit 1 (200)
    bw.push(0, 1)
    bw.push(1, 1)

    const decoded = decodeVp8lRgba(bw.toVp8lWebp())
    expect(decoded).not.toBeNull()
    expect(Array.from(decoded!.data)).toEqual([77, 10, 33, 255, 77, 200, 33, 255])
  })

  it('breaks ties toward top in Predictor 11 (Select) per RFC 9649 Section 4.1', () => {
    // 2x2 image with Predictor 11:
    //   TL = (20, 20, 20, 255), T = (40, 40, 40, 255), L = (0, 0, 0, 255)
    //   p = L + T - TL = 20 => distLeft = |20 - 0| = 20, distTop = |20 - 40| = 20 (exact tie!)
    //   RFC 9649 picks top (40), so residual 20 at (1, 1) yields 60 (left would wrongly yield 20).
    const bw = new BitWriter()
    writeVp8lHeader(bw, 2, 2, true)
    writeSingleModePredictorTransform(bw, 11)
    bw.push(0, 1) // no more transforms
    bw.push(0, 1) // no color cache
    bw.push(0, 1) // no meta-huffman
    // Channel residuals use only 2 symbols {20, 236} (bit 0 -> 20, bit 1 -> 236).
    bw.pushSimple2(20, 236) // G
    bw.pushSimple2(20, 236) // R
    bw.pushSimple2(20, 236) // B
    bw.pushSimple1(0) // A residual = 0 (preserves 255)
    bw.pushSimple1(0) // Dist

    // Pixel (0, 0): res (20, 20, 20) -> TL = 20
    bw.push(0, 1)
    bw.push(0, 1)
    bw.push(0, 1)
    // Pixel (1, 0): res (20, 20, 20) -> T = 20 + 20 = 40
    bw.push(0, 1)
    bw.push(0, 1)
    bw.push(0, 1)
    // Pixel (0, 1): res (236, 236, 236) -> L = (20 + 236) & 255 = 0
    bw.push(1, 1)
    bw.push(1, 1)
    bw.push(1, 1)
    // Pixel (1, 1): res (20, 20, 20) -> pred(T=40) + 20 = 60
    bw.push(0, 1)
    bw.push(0, 1)
    bw.push(0, 1)

    const decoded = decodeVp8lRgba(bw.toVp8lWebp())
    expect(decoded).not.toBeNull()
    expect(Array.from(decoded!.data)).toEqual([
      20, 20, 20, 255, 40, 40, 40, 255, 0, 0, 0, 255, 60, 60, 60, 255,
    ])
  })

  it('truncates toward zero for negative odd differences in Predictor 13 (ClampAddSubtractHalf)', () => {
    // 2x2 image with Predictor 13:
    //   R: TL=11, T=10, L=10 => avg=10, avg - TL = -1 => trunc(-1/2)=0 => pred=10, +res 11 => 21 (floor >>1 would give 20)
    //   G/B: TL=25, T=20, L=20 => avg=20, avg - TL = -5 => trunc(-5/2)=-2 => pred=18, +res 25 => 43 (floor >>1 would give 42)
    const bw = new BitWriter()
    writeVp8lHeader(bw, 2, 2, true)
    writeSingleModePredictorTransform(bw, 13)
    bw.push(0, 1) // no more transforms
    bw.push(0, 1) // no color cache
    bw.push(0, 1) // no meta-huffman
    bw.pushSimple2(25, 251) // G: bit 0 -> 25, bit 1 -> 251 (-5 mod 256)
    bw.pushSimple2(11, 255) // R: bit 0 -> 11, bit 1 -> 255 (-1 mod 256)
    bw.pushSimple2(25, 251) // B: bit 0 -> 25, bit 1 -> 251 (-5 mod 256)
    bw.pushSimple1(0) // A residual = 0
    bw.pushSimple1(0) // Dist

    // Pixel (0, 0): G=25, R=11, B=25 -> TL = (11, 25, 25, 255)
    bw.push(0, 1)
    bw.push(0, 1)
    bw.push(0, 1)
    // Pixel (1, 0): G=251, R=255, B=251 -> T = (10, 20, 20, 255)
    bw.push(1, 1)
    bw.push(1, 1)
    bw.push(1, 1)
    // Pixel (0, 1): G=251, R=255, B=251 -> L = (10, 20, 20, 255)
    bw.push(1, 1)
    bw.push(1, 1)
    bw.push(1, 1)
    // Pixel (1, 1): G=25, R=11, B=25 -> BR = (21, 43, 43, 255)
    bw.push(0, 1)
    bw.push(0, 1)
    bw.push(0, 1)

    const decoded = decodeVp8lRgba(bw.toVp8lWebp())
    expect(decoded).not.toBeNull()
    expect(Array.from(decoded!.data)).toEqual([
      11, 25, 25, 255, 10, 20, 20, 255, 10, 20, 20, 255, 21, 43, 43, 255,
    ])
  })

  it('returns null cleanly for non-WebP or lossy VP8 headers', () => {
    expect(decodeVp8lRgba(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull()
    const fakeLossy = new Uint8Array(24)
    fakeLossy.set([
      0x52, 0x49, 0x46, 0x46, 16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ])
    expect(decodeVp8lRgba(fakeLossy)).toBeNull()
  })
})
