import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore, replaceEditSchema } from "@oh-my-pi/pi-coding-agent/edit";
import { HashlineFallback, isHashlineRejection } from "@oh-my-pi/pi-coding-agent/edit/hashline-fallback";
import { resolveFileDisplayMode } from "@oh-my-pi/pi-coding-agent/utils/file-display-mode";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { fileToolSession } from "./helpers/Ucodingagen24";

const ENV_KEYS = ["PI_EDIT_VARIANT", "PI_STRICT_EDIT_MODE"] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, Bun.env[key]]));

let tempDir: string;

beforeEach(async () => {
	for (const key of ENV_KEYS) delete Bun.env[key];
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hashline-fallback-"));
});

afterEach(async () => {
	for (const key of ENV_KEYS) {
		if (originalEnv[key] === undefined) delete Bun.env[key];
		else Bun.env[key] = originalEnv[key];
	}
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

describe("HashlineFallback", () => {
	test("switches on the third rejection in a row, not the second", () => {
		const fallback = new HashlineFallback();
		expect(fallback.record(true)).toBeUndefined();
		expect(fallback.record(true)).toBeUndefined();
		expect(fallback.engaged).toBe(false);
		expect(fallback.record(true)).toEqual({ rejected: 3, calls: 3, consecutive: true });
		expect(fallback.engaged).toBe(true);
	});

	test("a successful edit ends a run of rejections", () => {
		const fallback = new HashlineFallback();
		for (const rejected of [true, true, false, true, true]) expect(fallback.record(rejected)).toBeUndefined();
		expect(fallback.record(true)).toEqual({ rejected: 3, calls: 3, consecutive: true });
	});

	test("switches once more than a quarter of the last eight edits were rejected", () => {
		const fallback = new HashlineFallback();
		for (const rejected of [true, false, true, false, false, false, false]) {
			expect(fallback.record(rejected)).toBeUndefined();
		}
		expect(fallback.record(true)).toEqual({ rejected: 3, calls: 8, consecutive: false });

		const quarter = new HashlineFallback();
		for (const rejected of [true, false, false, false, false, false, false, true]) {
			expect(quarter.record(rejected)).toBeUndefined();
		}
		expect(quarter.engaged).toBe(false);
	});

	test("counts the engine refusing the payload, not failures around it", () => {
		expect(
			["parse", "unknown_tag", "stale_tag", "out_of_range", "ambiguous_boundary"].every(isHashlineRejection),
		).toBe(true);
		expect(
			["io", "write_failed", "plan_mode", "no_change", "file_not_found", undefined].some(isHashlineRejection),
		).toBe(false);
	});
});

describe("EditTool hashline fallback", () => {
	async function setup() {
		const session = fileToolSession(tempDir, Settings.isolated());
		const file = path.join(tempDir, "a.ts");
		await Bun.write(file, "a\n");
		const tool = new EditTool(session);
		// `#0000` is a tag this session never issued: the engine refuses the payload.
		const reject = (id: string) => tool.execute(id, { input: "[a.ts#0000]\nPUT 1.=1:\n+A" });
		return { session, file, tool, reject };
	}

	test("the third rejected hashline edit switches the session to replace and says so", async () => {
		const { session, file, tool, reject } = await setup();
		for (const id of ["first", "second"]) {
			const result = await reject(id);
			expect(result.isError).toBe(true);
			expect(result.content).toHaveLength(1);
		}
		expect(tool.mode).toBe("hashline");

		const third = await reject("third");
		expect(third.isError).toBe(true);
		expect(third.content[1]).toMatchObject({
			type: "text",
			text: expect.stringContaining("switches from hashline to the replace format"),
		});
		expect(tool.mode).toBe("replace");
		expect(tool.parameters).toBe(replaceEditSchema);
		expect(resolveFileDisplayMode(session).hashLines).toBe(false);

		// A hashline call the model wrote in the same response still applies as hashline.
		const tag = getEditStore(session).recordSnapshot(file, "a\n");
		const late = await tool.execute("late", { input: `[a.ts#${tag}]\nPUT 1.=1:\n+A` });
		expect(late.isError).not.toBe(true);
		expect(await Bun.file(file).text()).toBe("A\n");
	});

	test("PI_EDIT_VARIANT keeps hashline however many edits are rejected", async () => {
		Bun.env.PI_EDIT_VARIANT = "hashline";
		const { tool, reject } = await setup();
		for (const id of ["first", "second", "third", "fourth"]) {
			const result = await reject(id);
			expect(result.isError).toBe(true);
			expect(result.content).toHaveLength(1);
		}
		expect(tool.mode).toBe("hashline");
	});
});
