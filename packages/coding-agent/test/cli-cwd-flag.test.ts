import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as os from "node:os";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { applyStartupCwd } from "@oh-my-pi/pi-coding-agent/cli/startup-cwd";
import * as utils from "@oh-my-pi/pi-utils";

const originalProjectDir = utils.getProjectDir();
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

afterEach(() => {
	vi.restoreAllMocks();
	if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
	utils.setProjectDir(originalProjectDir);
});
describe("parseArgs — --cwd flag", () => {
	it.each([["--cwd", "/work/project"], ["--cwd=/work/project"]].map(options => [options] as const))(
		"parses cwd from %j without leaking it into the prompt",
		options => {
			expect(parseArgs([...options, "hello"])).toMatchObject({ cwd: "/work/project", messages: ["hello"] });
		},
	);

	it("parses repeated --config overlays", () => {
		expect(parseArgs(["--config", "base.yml", "--config=team.yml", "hello"])).toMatchObject({
			config: ["base.yml", "team.yml"],
			messages: ["hello"],
		});
	});

	it.each([false, true])("applies cwd and normalizes before session lookup (relative: %s)", async relative => {
		const launch = TempDir.createSync("omp-cwd-");
		try {
			const target = launch.join("repo");
			fs.mkdirSync(target);
			utils.setProjectDir(launch.path());
			const parsed = parseArgs(["--cwd", relative ? "repo" : target, "--continue"]);
			await applyStartupCwd(parsed);
			expect(parsed).toMatchObject({ cwd: target, continue: true });
			expect(utils.getProjectDir()).toBe(target);
			expect(utils.normalizePathForComparison(process.cwd())).toBe(utils.normalizePathForComparison(target));
		} finally {
			utils.setProjectDir(originalProjectDir);
			await launch.remove();
		}
	});

	it.each([undefined, "EACCES"])(
		"keeps the old cwd on failure and adds a hint only for permission errors (%s)",
		async code => {
			const launch = TempDir.createSync("omp-cwd-denied-");
			const target = launch.join("blocked");
			utils.setProjectDir(launch.path());
			const chdir = vi.spyOn(process, "chdir").mockImplementation(() => {
				throw Object.assign(new Error("operation not permitted"), { code });
			});
			try {
				const hint = code
					? " On macOS, grant omp Files & Folders or Full Disk Access permission for the target directory."
					: "";
				await expect(applyStartupCwd(parseArgs(["--cwd", target]))).rejects.toMatchObject({
					message: `Cannot change working directory to ${target}: operation not permitted.${hint}`,
				});
				expect(utils.getProjectDir()).toBe(launch.path());
			} finally {
				chdir.mockRestore();
				utils.setProjectDir(originalProjectDir);
				await launch.remove();
			}
		},
	);

	it("uses the system temporary directory for Windows home launches", async () => {
		const home = String.raw`C:\Users\reporter`;
		const fallback = String.raw`C:\Users\reporter\AppData\Local\Temp`;
		if (!platformDescriptor) throw new Error("process.platform descriptor is unavailable");
		Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.spyOn(os, "tmpdir").mockReturnValue(fallback);
		vi.spyOn(utils, "getProjectDir").mockReturnValue(home);
		vi.spyOn(utils, "directoryExists").mockImplementation(async candidate => {
			return candidate === "/tmp" || candidate === fallback;
		});
		const setProjectDir = vi.spyOn(utils, "setProjectDir").mockImplementation(() => {});

		await applyStartupCwd(parseArgs([]));

		expect(setProjectDir).toHaveBeenCalledTimes(1);
		expect(setProjectDir).toHaveBeenCalledWith(fallback);
	});

	it("keeps an explicitly allowed home-rooted checkout in place", async () => {
		using tempDir = TempDir.createSync("omp-home-repo-");
		const home = tempDir.path();
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.spyOn(utils, "getProjectDir").mockReturnValue(home);
		const setProjectDir = vi.spyOn(utils, "setProjectDir").mockImplementation(() => {});

		await applyStartupCwd(parseArgs(["--print", "--allow-home"]));

		expect(setProjectDir).not.toHaveBeenCalled();
	});
});
