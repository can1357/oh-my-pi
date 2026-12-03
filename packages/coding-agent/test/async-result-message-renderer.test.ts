import { describe, expect, it } from "bun:test";
import { jsx } from "@oh-my-pi/pi-tui";
import "../src/ui/styles/messages";
import { printRows } from "../src/ui/print-rows";
import { AsyncResult, asyncResultRows } from "../src/ui/transcript/messages/async-cards";
import type { FrameRenderer } from "../src/ui/transcript/messages/frame";

const BUILT_IN = "Background job completed";

function renderCard(renderer: FrameRenderer): string {
	const message = {
		role: "custom",
		customType: "async-result",
		content: "<system-notice>Background job bg_1 has completed.</system-notice>",
		display: true,
		timestamp: 0,
		details: { jobId: "bg_1", type: "bash", label: "npm test", durationMs: 1234 },
	} as Parameters<typeof AsyncResult>[0]["message"];
	return Bun.stripANSI(
		printRows(() => AsyncResult({ message, expanded: false, visible: true, renderer }), 120).join("\n"),
	);
}

describe("async-result message renderer (#14131)", () => {
	it("lets a registered renderer own the card", () => {
		const rendered = renderCard(() => jsx("text", { spans: [{ t: "EXTENSION CARD" }] }));
		expect(rendered).toContain("EXTENSION CARD");
		expect(rendered).not.toContain(BUILT_IN);
	});

	it("keeps the built-in card when the renderer throws", () => {
		const rendered = renderCard(() => {
			throw new Error("boom");
		});
		expect(rendered).toContain(BUILT_IN);
		expect(rendered).not.toContain("<system-notice>");
	});
});

describe("async-result rows (#21357)", () => {
	it("marks each job by how it ended", () => {
		const rows = asyncResultRows({
			jobs: [
				{ jobId: "bg_16", type: "bash", status: "completed", durationMs: 1000 },
				{ jobId: "bg_17", type: "bash", status: "failed", durationMs: 600_000 },
				{ jobId: "bg_18", type: "bash", status: "cancelled", durationMs: 2000 },
			],
		});
		const heads = rows.map(row => {
			const head = row.parts[0]?.text ?? "";
			return [head.slice(head.indexOf(" ") + 1), row.parts[0]?.color, row.native.tone];
		});
		expect(heads).toEqual([
			["Background job completed", "success", "success"],
			["Background job failed", "error", "error"],
			["Background job cancelled", "warning", "warning"],
		]);
	});

	it("drops a receipted run's outcome row but keeps its notes", () => {
		const rows = asyncResultRows(
			{
				jobs: [
					{
						jobId: "Review11",
						type: "task",
						status: "completed",
						endTime: 1000,
						meta: {
							artifactError: "write",
							minimized: { filter: "dedupe", inputBytes: 4096, outputBytes: 1024, artifactId: "a1" },
						},
					},
					{ jobId: "bg_19", type: "bash", status: "completed", endTime: 2000 },
				],
			},
			1,
			run => run === "Review11@1000",
		);
		const text = rows.map(row => row.parts.map(part => part?.text ?? "").join(" "));
		expect(text).toHaveLength(3);
		expect(text[0]).toContain("Full output was not saved completely (artifact write failed)");
		expect(text[1]).toContain("Minimized: dedupe");
		expect(text[2]).toContain("bg_19");
		expect(text.join("\n")).not.toContain("Review11");
	});
});
