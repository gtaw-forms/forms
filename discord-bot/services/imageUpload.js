/**
 * imageUpload.js — upload image bytes to ImgLink from the VPS.
 *
 * Moved off the Cloud Function so the API key lives here (IMGLINK_API_KEY in
 * the VPS .env) and the bot stops paying a Firebase invocation per image. The
 * type sniffer is a copy of functions/src/utils/imageType.js; it is duplicated
 * because the bot tree deploys on its own and must not import from functions/.
 */
const IMGLINK_UPLOAD_URL = 'https://imglink.cc/api/v1/upload';
const IMGLINK_ALBUM = 'Coroners';
const IMGLINK_TIMEOUT_MS = 45_000;

const startsWith = (buf, bytes, offset = 0) => {
  if (buf.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) if (buf[offset + i] !== bytes[i]) return false;
  return true;
};
const ascii = (buf, offset, length) => {
  if (buf.length < offset + length) return '';
  return buf.subarray(offset, offset + length).toString('latin1');
};

/** Detect a supported image type from the first bytes of a buffer. */
export function sniffImageType(input) {
  if (!input || typeof input.length !== 'number' || input.length < 4) return null;
  const buf = input;
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', ext: 'png' };
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' };
  if (ascii(buf, 0, 6) === 'GIF87a' || ascii(buf, 0, 6) === 'GIF89a') return { mime: 'image/gif', ext: 'gif' };
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 4) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (ascii(buf, 0, 2) === 'BM') return { mime: 'image/bmp', ext: 'bmp' };
  if (startsWith(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buf, [0x4d, 0x4d, 0x00, 0x2a])) return { mime: 'image/tiff', ext: 'tiff' };
  if (startsWith(buf, [0x00, 0x00, 0x01, 0x00])) return { mime: 'image/x-icon', ext: 'ico' };
  if (ascii(buf, 4, 4) === 'ftyp') {
    const brand = ascii(buf, 8, 4);
    if (brand === 'avif' || brand === 'avis') return { mime: 'image/avif', ext: 'avif' };
  }
  const head = ascii(buf, 0, Math.min(buf.length, 1024)).trimStart();
  if (head.startsWith('<') && /<svg[\s>]/i.test(head)) return { mime: 'image/svg+xml', ext: 'svg' };
  return null;
}

/**
 * Upload a decoded image buffer to ImgLink.
 * @param {Buffer} buffer
 * @returns {Promise<{success:true,id:string|null,url:string,thumb:string,viewer:string|null}>}
 */
export async function uploadImageToImgLink(buffer) {
  const apiKey = (process.env.IMGLINK_API_KEY || '').trim();
  if (!apiKey) throw new Error('IMGLINK_API_KEY is not set on the VPS.');
  if (!buffer || !buffer.length) throw new Error('Image payload is empty.');

  const type = sniffImageType(buffer);
  if (!type) throw new Error('Unsupported image format. Use PNG, JPG, GIF, WebP, BMP, TIFF, AVIF, ICO or SVG.');

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: type.mime }), `phmc-${Date.now()}.${type.ext}`);
  form.append('album', IMGLINK_ALBUM);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMGLINK_TIMEOUT_MS);
  let res;
  let text = '';
  try {
    res = await fetch(IMGLINK_UPLOAD_URL, { method: 'POST', headers: { 'X-API-Key': apiKey }, body: form, signal: controller.signal });
    text = await res.text();
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON upstream page */ }

  if (!res.ok || !data?.success || !data?.url) {
    const detail = data?.error || text.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`ImgLink upload failed: ${detail}`);
  }

  return {
    success: true,
    id: data.id || null,
    url: data.url,
    thumb: data.thumbnail || data.url,
    viewer: data.viewer || null
  };
}
