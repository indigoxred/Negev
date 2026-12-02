export function parsePlexWebUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s?#\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
