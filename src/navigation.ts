export type Direction = -1 | 1;
export interface Stop {
  line: number;
  count: number;
}

// When inside a multi-line hunk, "previous" skips the current hunk, even on its final line.
export function adjacent(stops: Stop[], line: number, direction: Direction, anchor?: number) {
  if (anchor !== undefined) return stops[anchor + direction] ? anchor + direction : undefined;
  if (direction === 1) {
    const i = stops.findIndex((s) => s.line > line);
    return i < 0 ? undefined : i;
  }
  for (let i = stops.length - 1; i >= 0; i--)
    if (stops[i].line + Math.max(1, stops[i].count) <= line) return i;
  return undefined;
}

// Visit each other file at most once. Only wrap inside this file after trying the rest.
export function surrounding<T>(files: T[], from: number, direction: Direction) {
  const result: T[] = [];
  const start = from < 0 ? (direction === 1 ? -1 : files.length) : from;
  const length = from < 0 ? files.length : files.length - 1;
  for (let i = 1; i <= length; i++) result.push(files[(start + direction * i + files.length) % files.length]);
  return result;
}
