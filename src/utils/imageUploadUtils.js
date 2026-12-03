import { auth } from '../firebase';
import { reportHandledError } from './logging';

/**
 * Image uploads go to the morgue-api on the VPS over TLS, which files
 * every image in the `Coroners` album on ImgLink.cc. Auth is the user's
 * Firebase ID token (Bearer), verified server-side with the Admin SDK.
 */

const API_UPLOAD_URL = 'https://api.frosty-dev.uk/api/image/upload';

// Size pre-flights: reject before the upload. The API caps the base64 payload
// at 12 MB, so a ~7 MB base64 ceiling (~5 MB raw file) fails fast locally
// instead of burning server time and bandwidth on a deterministic failure.
const MAX_PROXY_BASE64_LEN = 7 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const assertUploadableSize = (base64Image) => {
  if (typeof base64Image === 'string' && base64Image.length > MAX_PROXY_BASE64_LEN) {
    throw new Error(
      `Image is too large (${(base64Image.length / 1024 / 1024).toFixed(1)} MB). Please use an image under ~5 MB.`
    );
  }
};

const assertFileSize = (file) => {
  if (file?.size > MAX_FILE_BYTES) {
    throw new Error(`Image is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Please use an image under ~5 MB.`);
  }
};

const readFileAsBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1]);
  reader.onerror = reject;
  reader.readAsDataURL(file);
});

// Proxy/nginx rejections (413 with no CORS headers), drops and offline all
// surface as an opaque TypeError ("NetworkError ...", "Failed to fetch").
// Translate to an actionable message instead of leaking the raw browser text.
const toActionableUploadError = (error) => {
  if (error instanceof TypeError && /networkerror|failed to fetch|load failed|network request failed/i.test(String(error?.message || ''))) {
    return new Error('Image upload failed: the server could not be reached or rejected the upload. Check your connection, or try a smaller image (under ~5 MB).');
  }
  return error;
};

const callImageUploadApi = async (image) => {
  // Single choke point: covers File and data-URL paths alike.
  assertUploadableSize(image);
  const idToken = await auth.currentUser?.getIdToken();
  if (!idToken) {
    throw new Error('You must be signed in to upload images.');
  }
  const response = await fetch(API_UPLOAD_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${idToken}`,
    },
    body: JSON.stringify({ image }),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    // Non-JSON body (proxy error page) — fall through to the status error.
  }
  if (!response.ok || !data) {
    const detail = data?.error
      || (response.status === 413 ? 'the image exceeds the server upload limit — use an image under ~5 MB'
        : `the image host returned HTTP ${response.status}`);
    console.error('[Upload] Image API upload failed:', response.status, detail);
    throw new Error(`Image upload failed: ${detail}`);
  }
  return data;
};

/** Normalise the API response into the shape callers consume. */
const toUploadResult = (data) => {
  if (!data?.success || !data?.url) {
    const detail = data?.error || 'the image host returned no URL';
    console.error('[Upload] ImgLink API upload failed:', detail);
    throw new Error(`Image upload failed: ${detail}`);
  }
  return {
    url: data.url,
    thumb: data.thumb || data.url,
    viewer: data.viewer || null,
  };
};

/** Upload a File/Blob and return its ImgLink URL. */
export const uploadImageToImgLink = async (file) => {
  try {
    assertFileSize(file);
    const base64Image = await readFileAsBase64(file);
    const data = await callImageUploadApi(base64Image);
    return toUploadResult(data);
  } catch (error) {
    // Single structured report (Sentry always, Discord for system errors).
    // No console.error here: the interceptor would forward the same failure
    // a second time. Callers surface the message to the user via toast.
    reportHandledError(error, { context: 'imageUploadUtils imglink file' });
    throw toActionableUploadError(error);
  }
};

/** Upload a data URL (e.g. a canvas render) and return its ImgLink URL. */
export const uploadDataUrlToImgLink = async (dataUrl) => {
  try {
    if (typeof dataUrl !== 'string' || !dataUrl.includes(',')) {
      throw new Error('Image data is not a valid data URL.');
    }
    const base64Image = dataUrl.split(',')[1];
    const data = await callImageUploadApi(base64Image);
    return toUploadResult(data);
  } catch (error) {
    reportHandledError(error, { context: 'imageUploadUtils imglink dataUrl' });
    throw toActionableUploadError(error);
  }
};

/** Back-compat alias: the old fallback chain is gone, ImgLink is the only host. */
export const uploadImage = uploadImageToImgLink;
