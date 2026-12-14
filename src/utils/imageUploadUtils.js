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

// The VPS aborts a hung ImgLink upstream after 45s; the client-side fetch
// gets its own (longer) backstop so a wedged proxy/nginx can't hang the UI
// forever. AbortError text ("This operation was aborted") is mapped to a
// friendly message below — never surfaced raw (2026-12-10 map-modal outage).
const CLIENT_UPLOAD_TIMEOUT_MS = 60_000;

const isAbortError = (error) =>
  error?.name === 'AbortError' || /abort/i.test(String(error?.message || ''));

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
  if (isAbortError(error)) {
    return new Error('Image upload timed out: the image host is slow right now. Try again in a minute, or use a smaller image (under ~5 MB).');
  }
  if (error instanceof TypeError && /networkerror|failed to fetch|load failed|network request failed/i.test(String(error?.message || ''))) {
    return new Error('Image upload failed: the server could not be reached or rejected the upload. Check your connection, or try a smaller image (under ~5 MB).');
  }
  // 502/504 from the morgue-api image route (or the friendly timeout text it
  // now returns) mean the upstream host hung — retryable, not the user's fault.
  // Matches the raw abort text too, so a legacy "This operation was aborted"
  // body can never reach the user unmapped.
  if (/http 50[234]|timed out|timeout|abort|image host is slow/i.test(String(error?.message || ''))) {
    return new Error('Image upload failed: the image host is slow right now. Try again in a minute, or use a smaller image (under ~5 MB).');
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_UPLOAD_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(API_UPLOAD_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ image }),
      signal: controller.signal,
    });
  } catch (fetchError) {
    clearTimeout(timer);
    throw toActionableUploadError(fetchError);
  }
  clearTimeout(timer);
  let data = null;
  try {
    data = await response.json();
  } catch {
    // Non-JSON body (proxy error page) — fall through to the status error.
  }
  if (!response.ok || !data) {
    const detail = data?.error
      || (response.status === 413 ? 'the image exceeds the server upload limit — use an image under ~5 MB'
        : response.status === 504 ? 'the image host timed out — try again in a minute'
        : `the image host returned HTTP ${response.status}`);
    // No console.error here on top of the throw: the callers report once via
    // reportHandledError, and the interceptor would forward the same failure
    // a second time (2026-12-10 produced duplicate Discord error posts).
    throw toActionableUploadError(new Error(`Image upload failed: ${detail}`));
  }
  return data;
};

/** Normalise the API response into the shape callers consume. */
const toUploadResult = (data) => {
  if (!data?.success || !data?.url) {
    const detail = data?.error || 'the image host returned no URL';
    // No console.error: the callers report once via reportHandledError.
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
