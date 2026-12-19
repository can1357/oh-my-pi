import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { renderPdfPageScreenshot } from "@oh-my-pi/pi-coding-agent/tools/read-pdf";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { readRgba } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { toolSession } from "../helpers/ucodingagen7";

/** Side of each page's black square as a fraction of the page, distinct per page. */
const SQUARE_FRACTIONS = [0.3, 0.7];

/** A letter-size PDF whose page N is a centred black square covering `SQUARE_FRACTIONS[N - 1]` of each side. */
function squaresPdf(): Buffer {
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${SQUARE_FRACTIONS.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${SQUARE_FRACTIONS.length} >>`,
	];
	for (const fraction of SQUARE_FRACTIONS) {
		const pageId = objects.length + 1;
		const width = 612 * fraction;
		const height = 792 * fraction;
		const content = `0 g ${(612 - width) / 2} ${(792 - height) / 2} ${width} ${height} re f`;
		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageId + 1} 0 R >>`,
			`<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
		);
	}
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((body, i) => {
		const offset = pdf.length;
		pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const xref = pdf.length;
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	pdf += offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf);
}

// The built-in rasterizer renders first, so these hold on a host with no pdftoppm, mutool or Chromium.
describe("PDF page rendering with the built-in rasterizer", () => {
	let dir: string;
	let pdfPath: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "read-pdf-rasterizer-"));
		pdfPath = path.join(dir, "squares.pdf");
		await Bun.write(pdfPath, squaresPdf());
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("renders the requested page with the page's long side at the read size", async () => {
		for (const [index, fraction] of SQUARE_FRACTIONS.entries()) {
			const shot = await renderPdfPageScreenshot(toolSession(dir), pdfPath, index + 1);
			try {
				expect(shot.mimeType).toBe("image/png");
				expect(Math.max(shot.width, shot.height)).toBe(874);
				expect(shot.height).toBeGreaterThan(shot.width);
				const { width, height, pixels } = (await readRgba(new Bun.Image(shot.dest)))!;
				let dark = 0;
				for (let i = 0; i < width * height * 4; i += 4) if (pixels[i] <= 15) dark++;
				expect(Math.abs(dark / (width * height) - fraction ** 2)).toBeLessThan(0.02);
			} finally {
				await fs.rm(shot.dest, { force: true });
			}
		}
	});

	it("reports a page past the end of the document as a tool error naming the page count", async () => {
		const failure = renderPdfPageScreenshot(toolSession(dir), pdfPath, 9);
		await expect(failure).rejects.toBeInstanceOf(ToolError);
		await expect(failure).rejects.toThrow("PDF page 9 is out of range: the document has 2 pages");
	});
});
