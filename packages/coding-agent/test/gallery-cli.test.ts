import { beforeAll, describe, expect, it } from "bun:test";
import {
	GALLERY_STATES,
	type GalleryState,
	GALLERY_SURFACES,
	parseGalleryStates,
	parseGallerySurfaces,
	renderGalleryState,
	renderGallerySurfaceSections,
	resolveFixture,
} from "@oh-my-pi/pi-coding-agent/cli/gallery-cli";
import {
	type GalleryFixture,
	getComposerGalleryInventory,
	getSegmentGalleryInventory,
} from "@oh-my-pi/pi-coding-agent/cli/gallery-fixtures";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { toolPresenterNames } from "@oh-my-pi/pi-coding-agent/ui/tools/registry";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	initTheme({ dark: "dark", light: "light" });
});

const render = async (name: string, state: GalleryState, width = 100, fixture = resolveFixture(name)) =>
	Bun.stripANSI((await renderGalleryState(name, fixture, state, width)).join("\n"));

describe("gallery harness", () => {
	it("parses state labels, legacy tokens and repeatable surfaces, rejecting unknown tokens", () => {
		expect(parseGalleryStates(["streaming args", "in progress", "done", "failed"])).toEqual([...GALLERY_STATES]);
		expect(parseGalleryStates(["streaming", "progress", "success", "error", "failed"])).toEqual([...GALLERY_STATES]);
		expect(() => parseGalleryStates(["bogus"])).toThrow(
			/Invalid --state 'bogus'.*streaming args.*in progress.*done.*failed/,
		);
		expect(parseGallerySurfaces(["segment", "tool", "segment"])).toEqual(["tool", "segment"]);
		expect(parseGallerySurfaces(["all"])).toEqual([...GALLERY_SURFACES]);
		expect(() => parseGallerySurfaces(["bogus"])).toThrow(/Invalid --surface 'bogus'.*tool.*composer.*segment.*all/);
	});

	it("orders surfaces tool then composer then segment and lets entry filters imply their surface", async () => {
		const composer = getComposerGalleryInventory()[0];
		const segment = getSegmentGalleryInventory()[0];
		const headings = async (options: Parameters<typeof renderGallerySurfaceSections>[0]) =>
			(await renderGallerySurfaceSections(options)).map(section => section.heading);
		const composerHeading = expect.stringContaining(`composer · ${composer}`);
		expect(
			await headings({ surfaces: [...GALLERY_SURFACES], tool: "bash", composer, segment, states: ["success"] }),
		).toEqual(["bash — Bash", composerHeading, `segment · ${segment}`]);
		expect(await headings({ tool: "bash", states: ["success"] })).toEqual(["bash — Bash"]);
		expect(await headings({ composer })).toEqual([composerHeading]);
		expect(await headings({ segment })).toEqual([`segment · ${segment}`]);
	});

	it("renders every registered tool in every lifecycle state", async () => {
		const empty: string[] = [];
		for (const name of toolPresenterNames()) {
			const fixture = resolveFixture(name);
			for (const state of GALLERY_STATES) {
				if ((await renderGalleryState(name, fixture, state, 100)).length === 0) empty.push(`${name}/${state}`);
			}
		}
		// Every block draws at least its header, except a pending ask whose questions live in the panel.
		expect(empty).toEqual(["ask/streaming", "ask/progress"]);
	});

	it("routes each state to the matching args/result (streaming args vs result, success vs error)", async () => {
		const fixture: GalleryFixture = {
			label: "Bash",
			streamingArgs: { command: "echo STREAM_MARK" },
			args: { command: "echo PROGRESS_MARK" },
			result: { content: [{ type: "text", text: "SUCCESS_OUT" }], details: { exitCode: 0 } },
			errorResult: { content: [{ type: "text", text: "ERROR_OUT" }], isError: true, details: { exitCode: 1 } },
		};
		const marks = ["STREAM_MARK", "PROGRESS_MARK", "SUCCESS_OUT", "ERROR_OUT"];
		const shown: Record<string, string[]> = {};
		for (const state of GALLERY_STATES) {
			const output = await render("bash", state, 100, fixture);
			shown[state] = marks.filter(mark => output.includes(mark));
		}
		expect(shown.streaming).toEqual(["STREAM_MARK"]);
		expect(shown.progress).not.toContain("SUCCESS_OUT");
		expect(shown.progress).toContain("PROGRESS_MARK");
		expect(shown.success).toContain("SUCCESS_OUT");
		expect(shown.success).not.toContain("ERROR_OUT");
		expect(shown.error).toContain("ERROR_OUT");
		expect(shown.error).not.toContain("SUCCESS_OUT");
	});

	it("renders curated fixtures: failed waits, read groups, URL receipts and process errors", async () => {
		const wait = await render("wait", "error");
		expect(wait).toContain("Subagent exited 1: Redis connection string is missing.");
		expect(wait).not.toContain("42 pass");

		const readGroup = await render("read_group", "success", 140);
		expect(readGroup).toContain("Read (4)");
		expect(readGroup.match(/packages\/coding-agent\/src\/task\/render\.ts/g)).toHaveLength(1);
		expect(readGroup).toContain("packages/coding-agent/src/task/render.ts:507-605,1070-1194,…,1270-1274");
		expect(readGroup).not.toContain("1210-1240");
		expect(readGroup).not.toContain("full file");

		const expectations: Array<[string, GalleryState, string[], string[]]> = [
			["write_agent", "success", ["IRC", "injected"], []],
			["write_agent_broadcast", "success", ["2 delivered", "1 failed", "not running"], []],
			["write_agent_failed_receipt", "success", ["failed", "not running"], []],
			["write_proc_cancel", "success", ["Build assets", "cancelled"], []],
			["write_agent", "error", ["IRC", "Peer messaging is unavailable"], ["Write"]],
			["read_proc_job", "error", ["Proc build-42"], ["Read proc://"]],
		];
		for (const [name, state, present, absent] of expectations) {
			const output = await render(name, state);
			for (const text of present) expect(output, `${name}/${state}`).toContain(text);
			for (const text of absent) expect(output, `${name}/${state}`).not.toContain(text);
		}
	});
});
