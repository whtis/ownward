export function wallClockToUtcMs(
  y: number,
  m: number,
  d: number,
  hh: number,
  mm: number,
  ss: number,
  msPart: number,
  timeZone: string,
): number {
  const targetUtc = Date.UTC(y, m - 1, d, hh, mm, ss, msPart);
  const offsetAt = (ts: number): number => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ts));
    const num = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const subMs = ((ts % 1000) + 1000) % 1000;
    const wallAsUtc = Date.UTC(num("year"), num("month") - 1, num("day"), num("hour"), num("minute"), num("second"), subMs);
    return wallAsUtc - ts;
  };
  let guess = targetUtc - offsetAt(targetUtc);
  const refined = targetUtc - offsetAt(guess);
  if (refined !== guess) guess = refined;
  return guess;
}
