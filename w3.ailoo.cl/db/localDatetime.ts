import {customType} from "drizzle-orm/mysql-core";

/**
 * DATETIME columns shared with the .NET admin (MotoMundi) hold Chile wall-clock time
 * (DateTime.Now), not UTC. Drizzle's built-in `datetime()` writes `toISOString()` (UTC)
 * and reads values back with a "Z" suffix, so rows written from Node end up 3-4 hours
 * ahead of rows written by the admin.
 *
 * `localDatetime` stores a JS Date as 'YYYY-MM-DD HH:mm:ss' in DB_LOCAL_TIME_ZONE
 * (default America/Santiago) and reads the stored wall clock back as the right instant,
 * following Chile's DST rules through Intl (no extra dependency).
 */
export const DEFAULT_DB_LOCAL_TIME_ZONE = "America/Santiago";

// Resolved lazily: the env file is loaded by connections/mysql.ts, possibly after this module.
export function getDbLocalTimeZone(): string {
    return process.env.DB_LOCAL_TIME_ZONE || DEFAULT_DB_LOCAL_TIME_ZONE;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
    let f = formatters.get(timeZone);
    if (!f) {
        f = new Intl.DateTimeFormat("en-US", {
            timeZone,
            hourCycle: "h23",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        });
        formatters.set(timeZone, f);
    }
    return f;
}

type WallClock = { year: number, month: number, day: number, hour: number, minute: number, second: number };

function wallClockAt(instantMs: number, timeZone: string): WallClock {
    const parts: Record<string, string> = {};
    for (const p of getFormatter(timeZone).formatToParts(new Date(instantMs))) {
        parts[p.type] = p.value;
    }
    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour) % 24,
        minute: Number(parts.minute),
        second: Number(parts.second),
    };
}

/** Offset (ms) of `timeZone` from UTC at the given instant, e.g. -3h => -10800000. */
function zoneOffsetMs(instantMs: number, timeZone: string): number {
    const w = wallClockAt(instantMs, timeZone);
    const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
    const truncated = instantMs - (((instantMs % 1000) + 1000) % 1000);
    return asUtc - truncated;
}

const pad = (n: number, len = 2) => String(n).padStart(len, "0");

/** Date -> 'YYYY-MM-DD HH:mm:ss' in the local zone. */
export function toLocalDbString(value: Date, timeZone = getDbLocalTimeZone()): string {
    const w = wallClockAt(value.getTime(), timeZone);
    return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)} ${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}`;
}

/**
 * Wall clock in `timeZone` -> instant.
 * Repeated hour (DST end): the earlier instant. Skipped hour (DST start): shifted forward
 * by the gap, like Temporal's "compatible" disambiguation.
 */
export function wallClockToInstant(wallAsUtcMs: number, timeZone = getDbLocalTimeZone()): number {
    const HALF_DAY = 12 * 3600 * 1000;
    const before = zoneOffsetMs(wallAsUtcMs - HALF_DAY, timeZone);
    const after = zoneOffsetMs(wallAsUtcMs + HALF_DAY, timeZone);

    const candidates = [wallAsUtcMs - before, wallAsUtcMs - after]
        .filter((t) => t + zoneOffsetMs(t, timeZone) === wallAsUtcMs); // reads back as the same wall clock

    if (candidates.length > 0) {
        return Math.min(...candidates);
    }
    // Gap: read with the offset in force before the transition.
    return wallAsUtcMs - before;
}

const DB_DATETIME = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?$/;

/** 'YYYY-MM-DD[ HH:mm[:ss[.ffffff]]]' (local zone) or a mysql2 Date -> instant. */
export function fromLocalDbValue(value: string | Date, timeZone = getDbLocalTimeZone()): Date {
    let wallAsUtc: number;
    if (value instanceof Date) {
        // mysql2 without drizzle's typeCast builds the Date from the stored components in the
        // process time zone (its default `timezone: 'local'`): read them back the same way.
        wallAsUtc = Date.UTC(value.getFullYear(), value.getMonth(), value.getDate(),
            value.getHours(), value.getMinutes(), value.getSeconds(), value.getMilliseconds());
    } else {
        const m = DB_DATETIME.exec(String(value).trim());
        if (!m) {
            return new Date(value);
        }
        const ms = m[7] ? Math.floor(Number(m[7].padEnd(6, "0")) / 1000) : 0;
        wallAsUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
            Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0), ms);
    }
    return new Date(wallClockToInstant(wallAsUtc, timeZone));
}

export const localDatetime = customType<{ data: Date, driverData: string }>({
    dataType() {
        return "datetime";
    },
    // drizzle never calls these with null (it passes null through), guarded anyway.
    toDriver(value: Date): string {
        if (value === null || value === undefined) {
            return value as any;
        }
        if (typeof value === "string") {
            return value; // already a DB literal
        }
        return toLocalDbString(value instanceof Date ? value : new Date(value as any));
    },
    fromDriver(value: string | Date): Date {
        if (value === null || value === undefined) {
            return value as any;
        }
        return fromLocalDbValue(value);
    },
});
