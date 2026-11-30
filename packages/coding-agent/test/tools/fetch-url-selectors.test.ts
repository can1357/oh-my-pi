import { expect, it } from "bun:test";
import { type ParsedReadUrlTarget, parseReadUrlTarget } from "@oh-my-pi/pi-coding-agent/tools/fetch";

const url = "https://example.com/foo";
const portUrl = "https://example.com:8080/foo";
const root = "https://example.com/";
const none = { kind: "none" } as const;
const raw = { kind: "raw" } as const;

type LinePair = [start: number, end: number];
function lines([first, ...remaining]: [LinePair, ...LinePair[]], raw = false): ParsedReadUrlTarget["sel"] {
	const range = ([startLine, endLine]: LinePair) => ({ startLine, endLine });
	return { kind: "lines", ranges: [range(first), ...remaining.map(range)], raw };
}

it.each<[string, string, ParsedReadUrlTarget["sel"]]>([
	[url, url, none],
	[`${url}:raw`, url, raw],
	[`${url}:50-100`, url, lines([[50, 100]])],
	[`${url}:50+10`, url, lines([[50, 59]])],
	[`${url}:50`, url, lines([[50, 50]])],
	[`${url}:-60`, url, { kind: "tail", raw: false, count: 60 }],
	[`${url}:raw:-60`, url, { kind: "tail", raw: true, count: 60 }],
	[
		`${url}:5-10,20-30`,
		url,
		lines([
			[5, 10],
			[20, 30],
		]),
	], // #6234
	[`${url}:raw:1-120`, url, lines([[1, 120]], true)], // #6230
	[`${url}:1-120:raw`, url, lines([[1, 120]], true)],
	[`${url}:raw:17`, url, lines([[17, 17]], true)],
	[`${url}:17:raw`, url, lines([[17, 17]], true)],
	[portUrl, portUrl, none],
	[`${portUrl}:raw`, portUrl, raw],
	[`${url}:abc`, `${url}:abc`, none],
	[`${root}:80`, root, lines([[80, 80]])],
	["http:/example.com/foo", "http://example.com/foo", none],
	["https:/example.com/foo:50-100", url, lines([[50, 100]])],
])("parses read URL %s", (input, path, sel) => {
	expect(parseReadUrlTarget(input)).toEqual({ path, sel });
});

it("leaves filesystem paths to the local reader", () => {
	expect(parseReadUrlTarget("/etc/hosts")).toBeNull();
});

it.each(["5-10:20-30", "5-10:-30"])("rejects two range groups (%s)", selector => {
	expect(() => parseReadUrlTarget(`${url}:${selector}`)).toThrow(/range groups/);
});
