import type { UserImageInput } from './types'

export const USER_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
export const MAX_USER_IMAGES = 8
export const MAX_USER_IMAGE_MIB = 20
const MAX_EDGE = 2048

export async function prepareUserImage(file: Blob): Promise<UserImageInput> {
  const bitmap = await createImageBitmap(file)
  try {
    const scale = MAX_EDGE / Math.max(bitmap.width, bitmap.height)
    if (scale >= 1) return { blob: file, width: bitmap.width, height: bitmap.height }

    const canvas = document.createElement('canvas')
    const width = (canvas.width = Math.max(1, Math.round(bitmap.width * scale)))
    const height = (canvas.height = Math.max(1, Math.round(bitmap.height * scale)))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas unavailable')
    context.drawImage(bitmap, 0, 0, width, height)
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/webp', 0.9)
    )
    if (!blob) throw new Error('Image encoding failed')
    return { blob, width, height }
  } finally {
    bitmap.close()
  }
}
