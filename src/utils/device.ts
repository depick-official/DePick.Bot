/**
 * Device identity for the backend's one-device/N-accounts rule (depick-backend
 * DeviceBindingService). A random id this web view keeps per origin, in localStorage and a
 * cookie so either surviving restores it. Storage is shared by every Telegram account used
 * in the same app, which is exactly what the rule counts. Sent as `x-device-id` on every
 * request; the login routes refuse without it when the rule is enforced.
 *
 * Same scheme as depickio `src/utils/device.ts`, without the fingerprint.
 */
const DEVICE_ID_KEY = 'dp_did';
const COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

let deviceId: string | null = null;

function readCookie(name: string): string | null {
  const match = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function writeCookie(name: string, value: string) {
  document.cookie = `${name}=${encodeURIComponent(value)}; Max-Age=${COOKIE_MAX_AGE_S}; Path=/; SameSite=Lax; Secure`;
}

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Restore the stored id from either store, or create one and write both. Idempotent. */
export function getDeviceId(): string {
  if (deviceId) return deviceId;
  let id: string | null = null;
  try {
    id = localStorage.getItem(DEVICE_ID_KEY);
  } catch {
    /* storage unavailable: fall through to the cookie */
  }
  if (!id || !ID_PATTERN.test(id)) id = readCookie(DEVICE_ID_KEY);
  if (!id || !ID_PATTERN.test(id)) id = randomId();
  try {
    localStorage.setItem(DEVICE_ID_KEY, id);
  } catch {
    /* cookie alone will do */
  }
  writeCookie(DEVICE_ID_KEY, id);
  deviceId = id;
  return id;
}
