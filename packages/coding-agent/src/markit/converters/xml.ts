import { XMLParser } from "@oh-my-pi/pi-utils/xml";

/**
 * XML parser for the zip-based converters (EPUB, PPTX, XLSX): attributes under `@_`, text under
 * `#text`, entity expansion capped so a hostile package cannot balloon memory.
 */
export function createConverterXmlParser(options: { parseTagValue?: boolean } = {}): XMLParser {
	return new XMLParser({
		ignoreAttributes: false,
		attributeNamePrefix: "@_",
		textNodeName: "#text",
		...options,
		processEntities: { maxTotalExpansions: 1_000_000 },
	});
}
