// Minimal 5-field cron ("minute hour day-of-month month day-of-week") with Cloud Scheduler
// semantics: *, lists, ranges, steps (*/5, 1-10/2), month and weekday names, 7 = Sunday, and
// the classic rule that when both day fields are restricted a day matches if EITHER matches.
// Also accepts "every N minutes" / "every N hours" (App Engine cron style used by onSchedule).
// Time zones are applied through Intl, so "Africa/Cairo" schedules follow local DST.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface Field {
  set: Set<number>;
  star: boolean;
}

function parseField(src: string, min: number, max: number, names?: string[]): Field {
  const set = new Set<number>();
  const star = src === "*" || src === "?";
  const val = (s: string): number => {
    const lower = s.toLowerCase();
    if (names) {
      const i = names.indexOf(lower.slice(0, 3));
      if (i >= 0 && /^[a-z]+$/.test(lower)) return i + (min === 1 ? 1 : 0);
    }
    const n = Number(s);
    if (!Number.isInteger(n)) throw new Error(`bad cron value "${s}"`);
    return n;
  };
  for (const part of src.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad cron step in "${part}"`);
    let lo: number;
    let hi: number;
    if (rangePart === "*" || rangePart === "?") {
      lo = min;
      hi = max;
    } else if (rangePart!.includes("-")) {
      const [a, b] = rangePart!.split("-");
      lo = val(a!);
      hi = val(b!);
    } else {
      lo = val(rangePart!);
      hi = stepPart ? max : lo;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range in "${part}" (${min}-${max})`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return { set, star };
}

export interface CronSpec {
  source: string;
  timeZone: string;
  /** Next fire time strictly after `after`. */
  next(after: Date): Date;
}

function wallClock(d: Date, timeZone: string) {
  if (timeZone === "UTC" || timeZone === "Etc/UTC") {
    return { minute: d.getUTCMinutes(), hour: d.getUTCHours(), day: d.getUTCDate(), month: d.getUTCMonth() + 1, weekday: d.getUTCDay() };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    minute: "numeric",
    hour: "numeric",
    day: "numeric",
    month: "numeric",
    weekday: "short",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return {
    minute: Number(get("minute")),
    hour: Number(get("hour")),
    day: Number(get("day")),
    month: Number(get("month")),
    weekday: DAYS.indexOf(get("weekday").toLowerCase().slice(0, 3)),
  };
}

export function parseCron(source: string, timeZone = "UTC"): CronSpec {
  const src = source.trim();
  const every = /^every\s+(\d+)\s+(minutes?|mins?|hours?)$/i.exec(src);
  if (every) {
    const n = Number(every[1]);
    if (n < 1) throw new Error(`bad schedule "${source}"`);
    const stepMs = (/^h/i.test(every[2]!) ? 60 : 1) * n * 60_000;
    return {
      source: src,
      timeZone,
      next(after) {
        return new Date((Math.floor(after.getTime() / stepMs) + 1) * stepMs);
      },
    };
  }
  const f = src.split(/\s+/);
  if (f.length !== 5) throw new Error(`cron must have 5 fields: "${source}"`);
  const minute = parseField(f[0]!, 0, 59);
  const hour = parseField(f[1]!, 0, 23);
  const dom = parseField(f[2]!, 1, 31);
  const month = parseField(f[3]!, 1, 12, MONTHS);
  const dowRaw = parseField(f[4]!, 0, 7, DAYS);
  const dow = new Set([...dowRaw.set].map((d) => (d === 7 ? 0 : d)));
  new Intl.DateTimeFormat("en-US", { timeZone }); // throws on an unknown zone

  const dayMatches = (day: number, wd: number) => {
    if (dom.star && dowRaw.star) return true;
    if (dom.star) return dow.has(wd);
    if (dowRaw.star) return dom.set.has(day);
    return dom.set.has(day) || dow.has(wd);
  };

  return {
    source: src,
    timeZone,
    next(after) {
      let t = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
      const limit = t + 366 * 24 * 60 * 60_000 * 5;
      while (t < limit) {
        const w = wallClock(new Date(t), timeZone);
        if (!month.set.has(w.month) || !dayMatches(w.day, w.weekday)) {
          t += 60 * 60_000 - (w.minute * 60_000); // skip to the next hour boundary
          continue;
        }
        if (!hour.set.has(w.hour)) {
          t += 60 * 60_000 - (w.minute * 60_000);
          continue;
        }
        if (minute.set.has(w.minute)) return new Date(t);
        t += 60_000;
      }
      throw new Error(`cron "${source}" never fires`);
    },
  };
}
