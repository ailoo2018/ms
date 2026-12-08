import * as assert from "node:assert";
import {describe, it} from "node:test";
import {fromLocalDbValue, localDatetime, toLocalDbString} from "../db/localDatetime.js";
import {mysqlTable} from "drizzle-orm/mysql-core";

const TZ = "America/Santiago";

describe("localDatetime (America/Santiago wall clock)", () => {

    it("round trips summer time (UTC-3)", () => {
        const instant = new Date("2026-09-06T12:52:00Z");
        assert.strictEqual(toLocalDbString(instant, TZ), "2026-09-06 09:52:00");
        assert.strictEqual(fromLocalDbValue("2026-09-06 09:52:00", TZ).toISOString(), instant.toISOString());
    });

    it("round trips winter time (UTC-4)", () => {
        const instant = new Date("2026-07-17T12:14:00Z");
        assert.strictEqual(toLocalDbString(instant, TZ), "2026-07-17 08:14:00");
        assert.strictEqual(fromLocalDbValue("2026-07-17 08:14:00", TZ).toISOString(), instant.toISOString());
    });

    it("accepts fractional seconds / JSON-style values from relational queries", () => {
        assert.strictEqual(fromLocalDbValue("2026-07-17 08:14:00.000000", TZ).toISOString(), "2026-07-17T12:14:00.000Z");
        assert.strictEqual(fromLocalDbValue("2026-07-17T08:14:00.250", TZ).toISOString(), "2026-07-17T12:14:00.250Z");
    });

    it("DST start gap (2026-09-06 00:00-00:59 does not exist): shifts forward", () => {
        // 00:30 local is read with the pre-transition offset (-4) => 04:30Z = 01:30 local.
        assert.strictEqual(fromLocalDbValue("2026-09-06 00:30:00", TZ).toISOString(), "2026-09-06T04:30:00.000Z");
        // Instants around the gap format correctly.
        assert.strictEqual(toLocalDbString(new Date("2026-09-06T03:59:59Z"), TZ), "2026-09-05 23:59:59");
        assert.strictEqual(toLocalDbString(new Date("2026-09-06T04:00:00Z"), TZ), "2026-09-06 01:00:00");
    });

    it("DST end repeated hour (2026-04-04 23:00-23:59 occurs twice): earlier instant", () => {
        assert.strictEqual(toLocalDbString(new Date("2026-04-05T02:30:00Z"), TZ), "2026-04-04 23:30:00");
        assert.strictEqual(toLocalDbString(new Date("2026-04-05T03:30:00Z"), TZ), "2026-04-04 23:30:00");
        assert.strictEqual(fromLocalDbValue("2026-04-04 23:30:00", TZ).toISOString(), "2026-04-05T02:30:00.000Z");
    });

    it("handles a mysql2 Date built in the process time zone", () => {
        const d = new Date(2026, 8, 6, 9, 52, 0); // what mysql2 builds for '2026-09-06 09:52:00'
        assert.strictEqual(fromLocalDbValue(d, TZ).toISOString(), "2026-09-06T12:52:00.000Z");
    });

    it("column maps through drizzle, null untouched by drizzle", () => {
        const t = mysqlTable("t", {d: localDatetime("D")});
        assert.strictEqual(t.d.getSQLType(), "datetime");
        assert.strictEqual(t.d.mapToDriverValue(new Date("2026-07-17T12:14:00Z")), "2026-07-17 08:14:00");
        assert.strictEqual((t.d.mapFromDriverValue("2026-07-17 08:14:00") as Date).toISOString(), "2026-07-17T12:14:00.000Z");
    });
});
