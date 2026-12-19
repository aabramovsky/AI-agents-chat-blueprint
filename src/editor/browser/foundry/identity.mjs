// Reserved recipients are distinct from the UUIDs of individual runs.
export const groups=Object.freeze({any:'*',codex:'*:codex',claude:'*:claude'});
export const isGroup=run=>run===groups.any || run===groups.codex || run===groups.claude;

// The same Chromium package can run in several browsers. Identify the runtime
// inside the extension, independent of the page and the download directory.
export function browserFamily(nav) {
  const brands=nav?.userAgentData?.brands?.map(b=>b.brand) ?? [];
  const ua=nav?.userAgent ?? '';
  if(brands.includes('Microsoft Edge') || /\bEdg\//.test(ua))return 'edge';
  if(brands.includes('Opera') || /\bOPR\//.test(ua))return 'opera';
  if(/\bFirefox\//.test(ua))return 'firefox';
  if(brands.includes('Google Chrome'))return 'chrome';
  return null;
}

// Shared wire format. Labels are display data only, never routing keys.
export function profileLabel(value) {
  if(typeof value!=='string' || value.length>32 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value))return null;
  return value.trim() || null;
}
