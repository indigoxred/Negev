// Shoko can serialize sub-millisecond .NET timestamps. Date.parse orders
// offsets correctly but truncates precision beyond milliseconds.
export function compareProviderRevisions(incoming, known) {
  if (typeof incoming !== 'string' || typeof known !== 'string') return NaN;
  const left = Date.parse(incoming), right = Date.parse(known);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return NaN;
  if (left !== right) return Math.sign(left - right);
  const remainder = value => (value.match(/T\d\d:\d\d:\d\d\.\d{3}(\d+)/)?.[1] ?? '').replace(/0+$/, '');
  const a = remainder(incoming), b = remainder(known);
  return a === b ? 0 : a < b ? -1 : 1;
}

export const providerRevisionOlder = (incoming, known) => compareProviderRevisions(incoming, known) < 0;
