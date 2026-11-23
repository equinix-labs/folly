/** The values of the `{name}` segments of a path template, read from a concrete path. */
export function extractPathParams(template: string, path: string): Record<string, string> {
  const t = template.split('/');
  const p = path.split('/');
  const out: Record<string, string> = {};
  t.forEach((seg, i) => {
    const m = /^\{([^}]+)\}$/.exec(seg);
    if (m && p[i] !== undefined) out[m[1] as string] = decodeURIComponent(p[i] as string);
  });
  return out;
}
