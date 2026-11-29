import { describe, expect, test } from "bun:test";
import { XMLParser } from "../src/xml";

const converterOptions = {
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	textNodeName: "#text",
	processEntities: { maxTotalExpansions: 1_000_000 },
} as const;

const parser = new XMLParser(converterOptions);

test("preserves the converter shape for namespace prefixes, attributes, repeated text tags, and CDATA", () => {
	const xml = `<?xml version="1.0"?><p:sld xmlns:p="p"><a:t>Roadmap &amp; Plan</a:t><a:t><![CDATA[ <Q3> ]]></a:t><p:id r="01" xml:space="preserve"> Hello </p:id></p:sld>`;
	expect(parser.parse(xml)).toEqual({
		"?xml": { "@_version": "1.0" },
		"p:sld": {
			"a:t": ["Roadmap & Plan", " <Q3> "],
			"p:id": { "#text": "Hello", "@_r": "01", "@_xml:space": "preserve" },
			"@_xmlns:p": "p",
		},
	});
});

describe("XMLParser option and content edges", () => {
	test("handles arrays, self-closing tags, mixed content, entities, CDATA, comments, and processing instructions", () => {
		const xml = `<!-- comment --><?work ignored?><r code="001"><item/><item a="2"> 01 </item><mixed>before<b>bold</b>after &lt; &#65;</mixed><data><![CDATA[x < y &amp; z]]></data></r>`;
		expect(parser.parse(xml)).toEqual({
			"?work": "",
			r: {
				item: ["", { "#text": 1, "@_a": "2" }],
				mixed: { b: "bold", "#text": "beforeafter < &#65;" },
				data: "x < y &amp; z",
				"@_code": "001",
			},
		});
	});

	test("honors value parsing, trimming, attributes, and isArray", () => {
		const xml = `<r a="01" b="true"><a> 1 </a><b> false </b><empty/></r>`;
		expect(new XMLParser({ ...converterOptions, parseTagValue: false }).parse(xml)).toEqual({
			r: { a: "1", b: "false", empty: "", "@_a": "01", "@_b": "true" },
		});
		expect(new XMLParser({ ...converterOptions, parseAttributeValue: true }).parse(xml)).toEqual({
			r: { a: 1, b: false, empty: "", "@_a": 1, "@_b": true },
		});
		expect(new XMLParser({ ...converterOptions, trimValues: false }).parse(xml)).toEqual({
			r: { a: " 1 ", b: " false ", empty: "", "@_a": "01", "@_b": "true" },
		});
		expect(
			new XMLParser({ ...converterOptions, isArray: (name, path) => name === "a" && path === "r.a" }).parse(xml),
		).toEqual({ r: { a: [1], b: false, empty: "", "@_a": "01", "@_b": "true" } });
		expect(new XMLParser().parse(`<r a="ignored"><x>1</x></r>`)).toEqual({ r: { x: 1 } });
	});

	test("recovers from malformed end tags and stray markup instead of looping forever", () => {
		// Every case below made the reader spin on a position it could not advance: the loop is
		// synchronous, so one malformed OPF/slide/sheet wedged the whole conversion with no error.
		expect(parser.parse(`<p>text<br>more</p>`)).toEqual({ p: { br: "more", "#text": "text" } });
		expect(parser.parse(`</x>`)).toEqual({});
		expect(parser.parse(`<a><b></a>`)).toEqual({ a: { b: "" } });
		expect(parser.parse(`<a>x</b>y</a>`)).toEqual({ a: "x" });
		expect(parser.parse(`<a / >`)).toEqual({ a: "" });
	});
});
