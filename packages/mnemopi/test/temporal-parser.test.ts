import { describe, expect, it } from "bun:test";
import { extractTemporal, parseNlDate } from "@oh-my-pi/pi-mnemopi/core/temporal-parser";

const REF = new Date("2026-05-20T15:30:00Z"); // Wednesday

describe("temporal parser", () => {
	it.each([
		["Meeting was on 2026-05-15", "2026-05-15", "day", ["2026-05-15", "week-20-2026", "friday"]],
		["Bad leap day 2026-02-29", null, "unknown", []],
		["today", "2026-05-20", "day", ["2026-05-20", "wednesday"]],
		["yesterday", "2026-05-19", "day", ["2026-05-19", "tuesday", "yesterday"]],
		["tomorrow", "2026-05-21", "day", ["2026-05-21", "thursday", "tomorrow"]],
		["last Monday", "2026-05-11", "day", ["2026-05-11", "week-20-2026", "monday", "last"]],
		["this Monday", "2026-05-18", "day", ["2026-05-18", "week-21-2026", "monday", "this"]],
		["next Monday", "2026-05-25", "day", ["2026-05-25", "week-22-2026", "monday", "next"]],
		["on Monday we discussed the API", "2026-05-18", "day", ["2026-05-18", "week-21-2026", "monday"]],
		["on Wednesday we discussed the API", "2026-05-20", "day", ["2026-05-20", "week-21-2026", "wednesday"]],
		["this week", "2026-05-20", "week", ["week-21-2026", "this-week"]],
		["last week", "2026-05-13", "week", ["week-20-2026", "last-week"]],
		["next week", "2026-05-27", "week", ["week-22-2026", "next-week"]],
		["last month", "2026-04-01", "month", ["2026-04", "last-month"]],
		["next month", "2026-06-01", "month", ["2026-06", "next-month"]],
		["last year", "2025-01-01", "year", ["2025", "last-year"]],
		["next year", "2027-01-01", "year", ["2027", "next-year"]],
		["2 days ago", "2026-05-18", "day", ["2026-05-18", "2-days-ago"]],
		["3 hours ago", "2026-05-20", "day", ["2026-05-20", "3-hours-ago"]],
		["2 weeks back", "2026-05-06", "week", ["2026-05-06", "2-weeks-ago"]],
		["in 3 weeks", "2026-06-10", "week", ["2026-06-10", "in-3-weeks"]],
		["in 2 months", "2026-07-19", "week", ["2026-07-19", "in-2-months"]],
		["recently updated the server", "2026-05-20", "relative", ["recently"]],
		["a while ago we changed the server", "2026-05-20", "relative", ["vague"]],
	] as const)("extracts dates and tags for %s", (text, event_date, event_date_precision, temporal_tags) => {
		expect(extractTemporal(text, REF)).toMatchObject({ event_date, event_date_precision, temporal_tags });
	});

	it.each([
		["US 05/20/2026", "2026-05-20"],
		["EU 20/05/2026", "2026-05-20"],
		["Short year 5/20/26", "2026-05-20"],
		["Impossible 31/02/2026", null],
		["Shipped May 20, 2026", "2026-05-20"],
		["Shipped May 20th", "2026-05-20"],
		["Shipped Sep 7", "2026-09-07"],
		["Invalid Feb 30", null],
	] as const)("parses calendar date %s", (text, date) => {
		expect(extractTemporal(text, REF).event_date).toBe(date);
	});

	it.each([
		["last month", "2026-01-15T00:00:00Z", "2025-12-01"],
		["next month", "2026-12-15T00:00:00Z", "2027-01-01"],
		["yesterday", "2026-05-20", "2026-05-19"],
		["yesterday", "2026-05-20T02:00:00", "2026-05-19"],
		["yesterday", "2026-05-20T02:00:00Z", "2026-05-19"],
	] as const)("handles %s with reference %s", (text, reference, date) => {
		expect(extractTemporal(text, reference).event_date).toBe(date);
	});

	it("preserves Python's match order and the first absolute date", () => {
		expect(extractTemporal("day before yesterday", REF)).toMatchObject({
			event_date: "2026-05-19",
			temporal_tags: expect.arrayContaining(["yesterday"]),
		});
		expect(extractTemporal("Deployed v2 on 2026-01-15 and v3 yesterday", REF)).toMatchObject({
			event_date: "2026-01-15",
			primary_signal: "2026-01-15",
		});
	});

	it("extracts named times without requiring a date", () => {
		expect(extractTemporal("Had coffee this morning", REF)).toMatchObject({
			event_date: null,
			event_date_precision: "unknown",
			temporal_tags: ["morning"],
			primary_signal: "morning",
		});
		expect(extractTemporal("Yesterday evening we met", REF)).toMatchObject({
			event_date: "2026-05-19",
			temporal_tags: ["2026-05-19", "tuesday", "yesterday", "evening"],
		});
	});

	it("returns unknown without a temporal signal", () => {
		expect(extractTemporal("The database password is hunter2", REF)).toMatchObject({
			event_date: null,
			event_date_precision: "unknown",
			temporal_tags: [],
			primary_signal: null,
		});
	});

	it("parses natural-language dates directly", () => {
		const absolute = parseNlDate("2026-05-15", REF);
		expect(absolute?.[0].getUTCFullYear()).toBe(2026);
		expect(absolute?.[1]).toBe("day");
		expect(absolute?.[2]).toContain("2026-05-15");
		expect(parseNlDate("yesterday", REF)?.[0].toISOString().slice(0, 10)).toBe("2026-05-19");
		expect(parseNlDate("not a date at all", REF)).toBeNull();
	});
});
