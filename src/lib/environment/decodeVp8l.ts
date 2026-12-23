/**
 * Pure-TypeScript RFC 9649 WebP Lossless (VP8L) RGBA8 decoder.
 *
 * Used for packed data textures such as `HomeGrassTerrainField` (`uint16_be` terrain height in
 * `(R << 8) | G`), ensuring bit-exact integer decoding across all browsers without touching
 * 2D Canvas `getImageData()` (which is subject to anti-fingerprinting farbling, alpha
 * premultiplication, and OS display ICC gamut conversion).
 */

const CODE_LENGTH_CODE_ORDER = new Uint8Array([
  17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
])

// RFC 9649 Section 4.2.2: 120 2D neighborhood offsets (dx, dy) sorted by Euclidean distance.
const PLANE_CODE_TO_OFFSET = new Int8Array([
  0, 1, 1, 0, 1, 1, -1, 1, 0, 2, 2, 0, 1, 2, -1, 2, 2, 1, -2, 1, 2, 2, -2, 2, 0, 3, 3, 0, 1, 3, -1,
  3, 3, 1, -3, 1, 2, 3, -2, 3, 3, 2, -3, 2, 0, 4, 4, 0, 1, 4, -1, 4, 4, 1, -4, 1, 3, 3, -3, 3, 2, 4,
  -2, 4, 4, 2, -4, 2, 0, 5, 3, 4, -3, 4, 4, 3, -4, 3, 5, 0, 1, 5, -1, 5, 5, 1, -5, 1, 2, 5, -2, 5,
  5, 2, -5, 2, 4, 4, -4, 4, 3, 5, -3, 5, 5, 3, -5, 3, 0, 6, 6, 0, 1, 6, -1, 6, 6, 1, -6, 1, 2, 6,
  -2, 6, 6, 2, -6, 2, 4, 5, -4, 5, 5, 4, -5, 4, 3, 6, -3, 6, 6, 3, -6, 3, 0, 7, 7, 0, 1, 7, -1, 7,
  5, 5, -5, 5, 7, 1, -7, 1, 4, 6, -4, 6, 6, 4, -6, 4, 2, 7, -2, 7, 7, 2, -7, 2, 3, 7, -3, 7, 7, 3,
  -7, 3, 5, 6, -5, 6, 6, 5, -6, 5, 8, 0, 4, 7, -4, 7, 7, 4, -7, 4, 8, 1, 8, 2, 6, 6, -6, 6, 8, 3, 5,
  7, -5, 7, 7, 5, -7, 5, 8, 4, 6, 7, -6, 7, 7, 6, -7, 6, 8, 5, 7, 7, -7, 7, 8, 6, 8, 7,
])

const MAX_HUFFMAN_BITS = 15

interface HuffmanTree {
  readonly singleSymbol: number
  readonly mask: number
  readonly table: Int32Array | null
}

type Vp8lTransform =
  | { readonly kind: 0; readonly sizeBits: number; readonly data: Uint32Array }
  | { readonly kind: 1; readonly sizeBits: number; readonly data: Uint32Array }
  | { readonly kind: 2 }
  | {
      readonly kind: 3
      readonly origWidth: number
      readonly widthBits: number
      readonly palette: Uint32Array
    }

class BitReader {
  private readonly buf: Uint8Array
  private readonly end: number
  private bitPos: number

  constructor(buf: Uint8Array, startByte: number, endByte: number) {
    this.buf = buf
    this.end = endByte
    this.bitPos = startByte * 8
  }

  peek15(): number {
    const byteIdx = this.bitPos >>> 3
    const bitShift = this.bitPos & 7
    const b0 = byteIdx < this.end ? this.buf[byteIdx]! : 0
    const b1 = byteIdx + 1 < this.end ? this.buf[byteIdx + 1]! : 0
    const b2 = byteIdx + 2 < this.end ? this.buf[byteIdx + 2]! : 0
    return ((b0 | (b1 << 8) | (b2 << 16)) >>> bitShift) & 0x7fff
  }

  readBits(n: number): number {
    if (n === 0) return 0
    let val = 0
    let shift = 0
    let remaining = n
    while (remaining > 0) {
      const byteIdx = this.bitPos >>> 3
      if (byteIdx >= this.end) {
        throw new Error('VP8L bitstream truncated')
      }
      const bitOffset = this.bitPos & 7
      const take = Math.min(remaining, 8 - bitOffset)
      const mask = (1 << take) - 1
      val |= ((this.buf[byteIdx]! >>> bitOffset) & mask) << shift
      this.bitPos += take
      shift += take
      remaining -= take
    }
    return val >>> 0
  }

  decodeSymbol(tree: HuffmanTree): number {
    if (tree.singleSymbol >= 0) return tree.singleSymbol
    const entry = tree.table![this.peek15() & tree.mask]!
    if (entry < 0) throw new Error('Invalid VP8L prefix code')
    this.bitPos += entry & 31
    return entry >>> 5
  }
}

function subsampleSize(size: number, bits: number): number {
  return (size + (1 << bits) - 1) >>> bits
}

function sign8(u8: number): number {
  return (u8 << 24) >> 24
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v
}

function colorTransformDelta(t: number, c: number): number {
  return Math.imul(t, c) >> 5
}

function average2(a: number, b: number): number {
  const aA = a >>> 24
  const aR = (a >>> 16) & 0xff
  const aG = (a >>> 8) & 0xff
  const aB = a & 0xff
  const bA = b >>> 24
  const bR = (b >>> 16) & 0xff
  const bG = (b >>> 8) & 0xff
  const bB = b & 0xff
  return (
    ((((aA + bA) >>> 1) << 24) |
      (((aR + bR) >>> 1) << 16) |
      (((aG + bG) >>> 1) << 8) |
      ((aB + bB) >>> 1)) >>>
    0
  )
}

function addPixelsMod256(a: number, b: number): number {
  const a0 = ((a >>> 24) + (b >>> 24)) & 0xff
  const r0 = (((a >>> 16) & 0xff) + ((b >>> 16) & 0xff)) & 0xff
  const g0 = (((a >>> 8) & 0xff) + ((b >>> 8) & 0xff)) & 0xff
  const b0 = ((a & 0xff) + (b & 0xff)) & 0xff
  return ((a0 << 24) | (r0 << 16) | (g0 << 8) | b0) >>> 0
}

function clampAddSubtractFull(a: number, b: number, c: number): number {
  const a0 = clampByte((a >>> 24) + (b >>> 24) - (c >>> 24))
  const r0 = clampByte(((a >>> 16) & 0xff) + ((b >>> 16) & 0xff) - ((c >>> 16) & 0xff))
  const g0 = clampByte(((a >>> 8) & 0xff) + ((b >>> 8) & 0xff) - ((c >>> 8) & 0xff))
  const b0 = clampByte((a & 0xff) + (b & 0xff) - (c & 0xff))
  return ((a0 << 24) | (r0 << 16) | (g0 << 8) | b0) >>> 0
}

function clampAddSubtractHalf(a: number, b: number): number {
  const aA = a >>> 24
  const aR = (a >>> 16) & 0xff
  const aG = (a >>> 8) & 0xff
  const aB = a & 0xff
  // RFC 9649 Section 4.1: integer division truncates toward zero, matching C `(a - b) / 2`.
  const a0 = clampByte(aA + (((aA - (b >>> 24)) / 2) | 0))
  const r0 = clampByte(aR + (((aR - ((b >>> 16) & 0xff)) / 2) | 0))
  const g0 = clampByte(aG + (((aG - ((b >>> 8) & 0xff)) / 2) | 0))
  const b0 = clampByte(aB + (((aB - (b & 0xff)) / 2) | 0))
  return ((a0 << 24) | (r0 << 16) | (g0 << 8) | b0) >>> 0
}

function selectPredictor(left: number, top: number, topLeft: number): number {
  const lA = left >>> 24
  const lR = (left >>> 16) & 0xff
  const lG = (left >>> 8) & 0xff
  const lB = left & 0xff
  const tA = top >>> 24
  const tR = (top >>> 16) & 0xff
  const tG = (top >>> 8) & 0xff
  const tB = top & 0xff
  const tlA = topLeft >>> 24
  const tlR = (topLeft >>> 16) & 0xff
  const tlG = (topLeft >>> 8) & 0xff
  const tlB = topLeft & 0xff

  const pA = lA + tA - tlA
  const pR = lR + tR - tlR
  const pG = lG + tG - tlG
  const pB = lB + tB - tlB

  const distLeft = Math.abs(pA - lA) + Math.abs(pR - lR) + Math.abs(pG - lG) + Math.abs(pB - lB)
  const distTop = Math.abs(pA - tA) + Math.abs(pR - tR) + Math.abs(pG - tG) + Math.abs(pB - tB)
  // RFC 9649 Section 4.1: select left strictly when pL < pT; ties pick top.
  return distLeft < distTop ? left : top
}

function buildHuffmanTree(codeLengths: Uint8Array, alphabetSize: number): HuffmanTree {
  let maxBits = 0
  let nonZeroCount = 0
  let onlySymbol = 0
  for (let sym = 0; sym < alphabetSize; sym++) {
    const len = codeLengths[sym]!
    if (len > 0) {
      nonZeroCount++
      onlySymbol = sym
      if (len > maxBits) maxBits = len
    }
  }
  if (maxBits > MAX_HUFFMAN_BITS) {
    throw new Error(`VP8L prefix code exceeds ${MAX_HUFFMAN_BITS} bits`)
  }
  if (nonZeroCount <= 1) {
    return {
      singleSymbol: nonZeroCount === 1 ? onlySymbol : 0,
      mask: 0,
      table: null,
    }
  }

  const blCount = new Int32Array(maxBits + 1)
  for (let sym = 0; sym < alphabetSize; sym++) {
    const len = codeLengths[sym]!
    if (len > 0) blCount[len]!++
  }

  const nextCode = new Int32Array(maxBits + 1)
  let code = 0
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]!) << 1
    nextCode[bits] = code
  }

  const tableSize = 1 << maxBits
  const table = new Int32Array(tableSize).fill(-1)
  for (let sym = 0; sym < alphabetSize; sym++) {
    const len = codeLengths[sym]!
    if (len === 0) continue
    let c = nextCode[len]!
    nextCode[len] = c + 1
    let rev = 0
    for (let b = 0; b < len; b++) {
      rev = (rev << 1) | (c & 1)
      c >>>= 1
    }
    const step = 1 << len
    const packed = (sym << 5) | len
    for (let idx = rev; idx < tableSize; idx += step) {
      table[idx] = packed
    }
  }

  return {
    singleSymbol: -1,
    mask: tableSize - 1,
    table,
  }
}

function readHuffmanCode(br: BitReader, alphabetSize: number): HuffmanTree {
  const simple = br.readBits(1)
  if (simple === 1) {
    const numSymbols = br.readBits(1) + 1
    const first8Bits = br.readBits(1)
    const sym0 = br.readBits(first8Bits ? 8 : 1)
    if (sym0 >= alphabetSize) throw new Error('VP8L simple symbol out of range')
    if (numSymbols === 1) {
      return { singleSymbol: sym0, mask: 0, table: null }
    }
    const sym1 = br.readBits(8)
    if (sym1 >= alphabetSize) throw new Error('VP8L simple symbol 2 out of range')
    if (sym0 === sym1) {
      return { singleSymbol: sym0, mask: 0, table: null }
    }
    // RFC 9649 Section 3.7.2.1: canonical Huffman assigns bit 0 to min(s0, s1) and bit 1 to max(s0, s1).
    const lo = sym0 < sym1 ? sym0 : sym1
    const hi = sym0 < sym1 ? sym1 : sym0
    const table = new Int32Array([(lo << 5) | 1, (hi << 5) | 1])
    return { singleSymbol: -1, mask: 1, table }
  }

  const numCodeLengthCodes = br.readBits(4) + 4
  const codeLengthCodeLengths = new Uint8Array(19)
  for (let i = 0; i < numCodeLengthCodes; i++) {
    codeLengthCodeLengths[CODE_LENGTH_CODE_ORDER[i]!] = br.readBits(3)
  }
  const codeLengthTree = buildHuffmanTree(codeLengthCodeLengths, 19)

  let maxSymbol = alphabetSize
  if (br.readBits(1) === 1) {
    const lengthNbits = 2 + 2 * br.readBits(3)
    maxSymbol = Math.min(alphabetSize, 2 + br.readBits(lengthNbits))
  }

  const codeLengths = new Uint8Array(alphabetSize)
  let prevCodeLen = 8
  let symbol = 0
  while (symbol < alphabetSize) {
    if (maxSymbol-- === 0) break
    const codeLen = br.decodeSymbol(codeLengthTree)
    if (codeLen < 16) {
      codeLengths[symbol++] = codeLen
      if (codeLen !== 0) prevCodeLen = codeLen
    } else if (codeLen === 16) {
      const repeat = 3 + br.readBits(2)
      const end = Math.min(alphabetSize, symbol + repeat)
      codeLengths.fill(prevCodeLen, symbol, end)
      symbol = end
    } else {
      const repeat = codeLen === 17 ? 3 + br.readBits(3) : 11 + br.readBits(7)
      symbol = Math.min(alphabetSize, symbol + repeat)
    }
  }

  return buildHuffmanTree(codeLengths, alphabetSize)
}

function readPrefixCopyValue(br: BitReader, prefixCode: number): number {
  if (prefixCode < 4) return prefixCode + 1
  const extraBits = (prefixCode - 2) >>> 1
  const offset = (2 + (prefixCode & 1)) << extraBits
  return offset + br.readBits(extraBits) + 1
}

function planeCodeToDistance(xsize: number, planeCode: number): number {
  if (planeCode > 120) return planeCode - 120
  const idx = (planeCode - 1) * 2
  const xi = PLANE_CODE_TO_OFFSET[idx]!
  const yi = PLANE_CODE_TO_OFFSET[idx + 1]!
  const dist = xi + yi * xsize
  return dist < 1 ? 1 : dist
}

function decodeImageStream(
  br: BitReader,
  width: number,
  height: number,
  isTopLevel: boolean
): Uint32Array {
  const useColorCache = br.readBits(1) === 1
  let colorCacheBits = 0
  let colorCacheSize = 0
  let colorCache: Uint32Array | null = null
  let colorCacheShift = 0
  if (useColorCache) {
    colorCacheBits = br.readBits(4)
    if (colorCacheBits < 1 || colorCacheBits > 11) {
      throw new Error(`Invalid VP8L color cache bits: ${colorCacheBits}`)
    }
    colorCacheSize = 1 << colorCacheBits
    colorCache = new Uint32Array(colorCacheSize)
    colorCacheShift = 32 - colorCacheBits
  }

  let huffmanBits = 0
  let huffmanXsize = 0
  let huffmanImage: Uint32Array | null = null
  let numHtreeGroups = 1
  if (isTopLevel && br.readBits(1) === 1) {
    huffmanBits = br.readBits(3) + 2
    huffmanXsize = subsampleSize(width, huffmanBits)
    const huffmanYsize = subsampleSize(height, huffmanBits)
    huffmanImage = decodeImageStream(br, huffmanXsize, huffmanYsize, false)
    for (let i = 0; i < huffmanImage.length; i++) {
      const group = (huffmanImage[i]! >>> 8) & 0xffff
      huffmanImage[i] = group
      if (group + 1 > numHtreeGroups) numHtreeGroups = group + 1
    }
  }

  const greenAlphabetSize = 256 + 24 + colorCacheSize
  const groups: Array<readonly [HuffmanTree, HuffmanTree, HuffmanTree, HuffmanTree, HuffmanTree]> =
    new Array(numHtreeGroups)
  for (let g = 0; g < numHtreeGroups; g++) {
    groups[g] = [
      readHuffmanCode(br, greenAlphabetSize),
      readHuffmanCode(br, 256),
      readHuffmanCode(br, 256),
      readHuffmanCode(br, 256),
      readHuffmanCode(br, 40),
    ]
  }

  const numPixels = width * height
  const out = new Uint32Array(numPixels)
  let pos = 0
  let group = groups[0]!

  while (pos < numPixels) {
    if (huffmanImage !== null) {
      const x = pos % width
      const y = (pos - x) / width
      const metaIdx = (y >>> huffmanBits) * huffmanXsize + (x >>> huffmanBits)
      group = groups[huffmanImage[metaIdx]!]!
    }

    const code = br.decodeSymbol(group[0])
    if (code < 256) {
      const red = br.decodeSymbol(group[1])
      const blue = br.decodeSymbol(group[2])
      const alpha = br.decodeSymbol(group[3])
      const argb = ((alpha << 24) | (red << 16) | (code << 8) | blue) >>> 0
      out[pos++] = argb
      if (colorCache !== null) {
        colorCache[Math.imul(argb, 0x1e35a7bd) >>> colorCacheShift] = argb
      }
    } else if (code < 280) {
      const length = readPrefixCopyValue(br, code - 256)
      const distPrefix = br.decodeSymbol(group[4])
      const distCode = readPrefixCopyValue(br, distPrefix)
      const dist = planeCodeToDistance(width, distCode)
      if (pos < dist) throw new Error('VP8L backward reference precedes image start')
      const end = Math.min(numPixels, pos + length)
      while (pos < end) {
        const argb = out[pos - dist]!
        out[pos++] = argb
        if (colorCache !== null) {
          colorCache[Math.imul(argb, 0x1e35a7bd) >>> colorCacheShift] = argb
        }
      }
    } else {
      const argb = colorCache![code - 280]!
      out[pos++] = argb
    }
  }

  return out
}

function applyInversePredictorTransform(
  pixels: Uint32Array,
  width: number,
  height: number,
  sizeBits: number,
  modes: Uint32Array
): void {
  if (width === 0 || height === 0) return
  const tilesPerRow = subsampleSize(width, sizeBits)
  pixels[0] = addPixelsMod256(pixels[0]!, 0xff000000)
  for (let x = 1; x < width; x++) {
    pixels[x] = addPixelsMod256(pixels[x]!, pixels[x - 1]!)
  }

  for (let y = 1; y < height; y++) {
    const rowStart = y * width
    pixels[rowStart] = addPixelsMod256(pixels[rowStart]!, pixels[rowStart - width]!)
    const tileRow = (y >>> sizeBits) * tilesPerRow
    for (let x = 1; x < width; x++) {
      const idx = rowStart + x
      const mode = (modes[tileRow + (x >>> sizeBits)]! >>> 8) & 0xff
      const left = pixels[idx - 1]!
      const top = pixels[idx - width]!
      const topLeft = pixels[idx - width - 1]!
      const topRight = pixels[idx - width + 1]!
      let pred: number
      switch (mode) {
        case 0:
          pred = 0xff000000
          break
        case 1:
          pred = left
          break
        case 2:
          pred = top
          break
        case 3:
          pred = topRight
          break
        case 4:
          pred = topLeft
          break
        case 5:
          pred = average2(average2(left, topRight), top)
          break
        case 6:
          pred = average2(left, topLeft)
          break
        case 7:
          pred = average2(left, top)
          break
        case 8:
          pred = average2(topLeft, top)
          break
        case 9:
          pred = average2(top, topRight)
          break
        case 10:
          pred = average2(average2(left, topLeft), average2(top, topRight))
          break
        case 11:
          pred = selectPredictor(left, top, topLeft)
          break
        case 12:
          pred = clampAddSubtractFull(left, top, topLeft)
          break
        case 13:
          pred = clampAddSubtractHalf(average2(left, top), topLeft)
          break
        default:
          pred = 0xff000000
          break
      }
      pixels[idx] = addPixelsMod256(pixels[idx]!, pred)
    }
  }
}

function applyInverseColorTransform(
  pixels: Uint32Array,
  width: number,
  height: number,
  sizeBits: number,
  multipliers: Uint32Array
): void {
  const tilesPerRow = subsampleSize(width, sizeBits)
  for (let y = 0; y < height; y++) {
    const rowStart = y * width
    const tileRow = (y >>> sizeBits) * tilesPerRow
    for (let x = 0; x < width; x++) {
      const idx = rowStart + x
      const m = multipliers[tileRow + (x >>> sizeBits)]!
      const greenToRed = sign8(m & 0xff)
      const greenToBlue = sign8((m >>> 8) & 0xff)
      const redToBlue = sign8((m >>> 16) & 0xff)

      const argb = pixels[idx]!
      const green = (argb >>> 8) & 0xff
      const gSigned = sign8(green)
      const red = (((argb >>> 16) & 0xff) + colorTransformDelta(greenToRed, gSigned)) & 0xff
      let blue = ((argb & 0xff) + colorTransformDelta(greenToBlue, gSigned)) & 0xff
      blue = (blue + colorTransformDelta(redToBlue, sign8(red))) & 0xff
      pixels[idx] = ((argb & 0xff00ff00) | (red << 16) | blue) >>> 0
    }
  }
}

function applyInverseSubtractGreenTransform(pixels: Uint32Array): void {
  for (let i = 0; i < pixels.length; i++) {
    const argb = pixels[i]!
    const green = (argb >>> 8) & 0xff
    const red = (((argb >>> 16) & 0xff) + green) & 0xff
    const blue = ((argb & 0xff) + green) & 0xff
    pixels[i] = ((argb & 0xff00ff00) | (red << 16) | blue) >>> 0
  }
}

function applyInverseColorIndexingTransform(
  packedPixels: Uint32Array,
  packedWidth: number,
  height: number,
  origWidth: number,
  widthBits: number,
  palette: Uint32Array
): Uint32Array {
  const out = new Uint32Array(origWidth * height)
  const paletteLen = palette.length
  if (widthBits === 0) {
    for (let i = 0; i < out.length; i++) {
      const index = (packedPixels[i]! >>> 8) & 0xff
      out[i] = index < paletteLen ? palette[index]! : 0
    }
    return out
  }

  const bitsPerPixel = 8 >>> widthBits
  const indexMask = (1 << bitsPerPixel) - 1
  const xSubMask = (1 << widthBits) - 1
  for (let y = 0; y < height; y++) {
    const srcRow = y * packedWidth
    const dstRow = y * origWidth
    for (let x = 0; x < origWidth; x++) {
      const packedGreen = (packedPixels[srcRow + (x >>> widthBits)]! >>> 8) & 0xff
      const shift = (x & xSubMask) * bitsPerPixel
      const index = (packedGreen >>> shift) & indexMask
      out[dstRow + x] = index < paletteLen ? palette[index]! : 0
    }
  }
  return out
}

function locateVp8lChunk(bytes: Uint8Array): { start: number; end: number } | null {
  if (bytes.byteLength < 21) return null
  if (
    bytes[0] !== 0x52 || // 'R'
    bytes[1] !== 0x49 || // 'I'
    bytes[2] !== 0x46 || // 'F'
    bytes[3] !== 0x46 || // 'F'
    bytes[8] !== 0x57 || // 'W'
    bytes[9] !== 0x45 || // 'E'
    bytes[10] !== 0x42 || // 'B'
    bytes[11] !== 0x50 // 'P'
  ) {
    return null
  }

  let offset = 12
  const len = bytes.byteLength
  while (offset + 8 <= len) {
    const c0 = bytes[offset]!
    const c1 = bytes[offset + 1]!
    const c2 = bytes[offset + 2]!
    const c3 = bytes[offset + 3]!
    const size =
      (bytes[offset + 4]! |
        (bytes[offset + 5]! << 8) |
        (bytes[offset + 6]! << 16) |
        (bytes[offset + 7]! << 24)) >>>
      0
    const payloadStart = offset + 8
    const payloadEnd = payloadStart + size
    if (payloadEnd > len) return null
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
      return { start: payloadStart, end: payloadEnd }
    }
    offset = payloadStart + ((size + 1) & ~1)
  }
  return null
}

/**
 * Decodes a WebP Lossless (`VP8L`) buffer into un-premultiplied, linear-byte RGBA8 pixels.
 * Returns `null` if `bytes` is not a lossless `VP8L` WebP image (e.g. lossy `VP8 ` or PNG).
 */
export function decodeVp8lRgba(
  bytes: Uint8Array
): { width: number; height: number; data: Uint8Array } | null {
  const chunk = locateVp8lChunk(bytes)
  if (!chunk || chunk.end - chunk.start < 5) return null
  if (bytes[chunk.start] !== 0x2f) return null

  const br = new BitReader(bytes, chunk.start + 1, chunk.end)
  const imageWidth = br.readBits(14) + 1
  const imageHeight = br.readBits(14) + 1
  const alphaIsUsed = br.readBits(1) === 1
  const version = br.readBits(3)
  if (version !== 0) return null

  const transforms: Vp8lTransform[] = []
  let currentWidth = imageWidth
  while (br.readBits(1) === 1) {
    const kind = br.readBits(2)
    switch (kind) {
      case 0:
      case 1: {
        const sizeBits = br.readBits(3) + 2
        const blockW = subsampleSize(currentWidth, sizeBits)
        const blockH = subsampleSize(imageHeight, sizeBits)
        const data = decodeImageStream(br, blockW, blockH, false)
        transforms.push({ kind, sizeBits, data })
        break
      }
      case 2:
        transforms.push({ kind: 2 })
        break
      case 3: {
        const colorTableSize = br.readBits(8) + 1
        const palette = decodeImageStream(br, colorTableSize, 1, false)
        for (let i = 1; i < colorTableSize; i++) {
          palette[i] = addPixelsMod256(palette[i]!, palette[i - 1]!)
        }
        const widthBits =
          colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0
        const origWidth = currentWidth
        currentWidth = subsampleSize(currentWidth, widthBits)
        transforms.push({ kind: 3, origWidth, widthBits, palette })
        break
      }
    }
  }

  let pixels = decodeImageStream(br, currentWidth, imageHeight, true)

  for (let i = transforms.length - 1; i >= 0; i--) {
    const tr = transforms[i]!
    switch (tr.kind) {
      case 0:
        applyInversePredictorTransform(pixels, currentWidth, imageHeight, tr.sizeBits, tr.data)
        break
      case 1:
        applyInverseColorTransform(pixels, currentWidth, imageHeight, tr.sizeBits, tr.data)
        break
      case 2:
        applyInverseSubtractGreenTransform(pixels)
        break
      case 3:
        pixels = applyInverseColorIndexingTransform(
          pixels,
          currentWidth,
          imageHeight,
          tr.origWidth,
          tr.widthBits,
          tr.palette
        )
        currentWidth = tr.origWidth
        break
    }
  }

  const out = new Uint8Array(imageWidth * imageHeight * 4)
  for (let i = 0; i < pixels.length; i++) {
    const argb = pixels[i]!
    const dst = i * 4
    out[dst] = (argb >>> 16) & 0xff
    out[dst + 1] = (argb >>> 8) & 0xff
    out[dst + 2] = argb & 0xff
    out[dst + 3] = alphaIsUsed ? argb >>> 24 : 255
  }

  return { width: imageWidth, height: imageHeight, data: out }
}
