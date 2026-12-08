/** Product photo validation: the bytes decide the type, not only the label the client sent. */

export type PhotoType = 'image/jpeg' | 'image/png' | 'image/webp';

export const PHOTO_TYPES: readonly PhotoType[] = ['image/jpeg', 'image/png', 'image/webp'];

export const PHOTO_EXTENSION: Record<PhotoType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const startsWith = (b: Buffer, bytes: number[], at = 0): boolean =>
  b.length >= at + bytes.length && bytes.every((v, i) => b[at + i] === v);

/** The image type the file really is (from its signature), or undefined if it is not one we accept. */
export function sniffPhotoType(data: Buffer): PhotoType | undefined {
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(data, [0x52, 0x49, 0x46, 0x46]) && startsWith(data, [0x57, 0x45, 0x42, 0x50], 8))
    return 'image/webp';
  return undefined;
}

/** Decodes a legacy `data:image/...;base64,` photo (kept for the PWA contract) into bytes. */
export function decodeDataUrl(url: string): { data: Buffer; type: PhotoType } | undefined {
  const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(url);
  if (m === null) return undefined;
  const data = Buffer.from(m[2] ?? '', 'base64');
  const type = sniffPhotoType(data);
  return type === undefined ? undefined : { data, type };
}
