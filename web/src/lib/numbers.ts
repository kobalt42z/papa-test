// Number helpers from the reference phone.
export const clean = (x: string): string => x.replace(/[\s()\-\u200e\u200f\u202a-\u202e]/g, '');
export const target = (x: string): string | null =>
  /^[+*#\w.]+$/.test(x) ? encodeURIComponent(x).replace(/%2B/g, '+') : null;
export function dur(n: number): string {
  const p = (x: number) => String(x).padStart(2, '0');
  const h = Math.floor(n / 3600);
  return (h ? h + ':' : '') + p(Math.floor(n / 60) % 60) + ':' + p(n % 60);
}
