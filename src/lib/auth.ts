// Basic auth for every page and export, and a bearer secret for cron calls.
// Fails closed: if the credentials are not configured, nothing is served.

function safeEqual(a: string, b: string): boolean {
  // Constant-time compare that works in any runtime.
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export function checkBasicAuth(header: string | null, user?: string, pass?: string): boolean {
  if (!user || !pass) return false;
  if (!header || !header.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = atob(header.slice(6).trim());
  } catch {
    return false;
  }
  const i = decoded.indexOf(":");
  if (i < 0) return false;
  return safeEqual(decoded.slice(0, i), user) && safeEqual(decoded.slice(i + 1), pass);
}

export function checkCronAuth(header: string | null, secret?: string): boolean {
  if (!secret || !header) return false;
  return safeEqual(header, `Bearer ${secret}`);
}
