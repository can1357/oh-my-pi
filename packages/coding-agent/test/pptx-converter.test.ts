import { expect, it } from "bun:test";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { PptxConverter } from "../src/markit/converters/pptx";

const schema = "http://schemas.openxmlformats.org";
const rel = `${schema}/officeDocument/2006/relationships`;
const ns = `xmlns:p="${schema}/presentationml/2006/main" xmlns:a="${schema}/drawingml/2006/main" xmlns:r="${rel}"`;

function relationships(...items: [id: string, type: string, target: string][]): string {
	return `<Relationships xmlns="${schema}/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${rel}/${type}" Target="${target}"/>`).join("")}</Relationships>`;
}

function paragraph(...texts: string[]): string {
	return `<a:p>${texts.map(text => `<a:r><a:t>${text}</a:t></a:r>`).join("")}</a:p>`;
}

function shape(paragraphs: string, properties = ""): string {
	return `<p:sp>${properties}<p:txBody>${paragraphs}</p:txBody></p:sp>`;
}

function tree(root: string, children: string): string {
	return `<p:${root} ${ns}><p:cSld><p:spTree>${children}</p:spTree></p:cSld></p:${root}>`;
}

it("renders slides in presentation order, keeping run text, images, tables and notes", async () => {
	const picture =
		'<p:pic><p:nvPicPr><p:cNvPr name="Plot"/></p:nvPicPr><p:blipFill><a:blip r:embed="pic"/></p:blipFill></p:pic>';
	const cell = (text: string) => `<a:tc><a:txBody>${text}</a:txBody></a:tc>`;
	const rows = `<a:tr>${cell(paragraph("Key"))}${cell(paragraph("Value"))}</a:tr><a:tr>${cell(paragraph("one", "two") + paragraph("three"))}<a:tc/></a:tr>`;
	const table = `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
	const placeholder = '<p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr>';
	const input = await encodeArchive("zip", [
		[
			"ppt/presentation.xml",
			`<p:presentation ${ns}><p:sldIdLst><p:sldId id="256" r:id="second"/><p:sldId id="257" r:id="first"/></p:sldIdLst></p:presentation>`,
		],
		[
			"ppt/_rels/presentation.xml.rels",
			relationships(["first", "slide", "slides/slide1.xml"], ["second", "slide", "slides/slide2.xml"]),
		],
		["ppt/slides/slide1.xml", tree("sld", shape(paragraph("End")))],
		[
			"ppt/slides/slide2.xml",
			tree(
				"sld",
				picture +
					table +
					shape(paragraph("Intro &amp; overview")) +
					shape(paragraph("  ID: ", "00123", " true ") + paragraph("false")),
			),
		],
		[
			"ppt/slides/_rels/slide2.xml.rels",
			relationships(
				["pic", "image", "../media/chart.svg"],
				["notes", "notesSlide", "../notesSlides/notesSlide1.xml"],
			),
		],
		["ppt/media/chart.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>'],
		[
			"ppt/notesSlides/notesSlide1.xml",
			tree("notes", shape(paragraph("Hidden"), placeholder) + shape(paragraph("Speaker note"))),
		],
	]);
	const { markdown } = await new PptxConverter().convert(Buffer.from(input), { extension: ".pptx" });
	expect(markdown).toBe(
		[
			"<!-- Slide 1 -->",
			"# Intro & overview",
			"  ID: 00123 true ",
			"false",
			"<!-- image: Plot (slide 1) -->",
			"| Key | Value |",
			"| --- | --- |",
			"| one two three |  |",
			"",
			"### Notes:",
			"Speaker note",
			"",
			"<!-- Slide 2 -->",
			"# End",
		].join("\n"),
	);
});
