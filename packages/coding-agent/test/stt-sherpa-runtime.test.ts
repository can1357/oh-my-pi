import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { loadSherpaRuntime, SHERPA_PACKAGE } from "@oh-my-pi/pi-coding-agent/stt/sherpa-runtime";
import * as utils from "@oh-my-pi/pi-utils";

afterEach(() => mock.restore());

it("propagates Sherpa initialization errors without retrying installation", async () => {
	using dir = utils.TempDir.createSync("omp-sherpa-");
	await Bun.write(
		dir.join("node_modules", SHERPA_PACKAGE, "package.json"),
		JSON.stringify({ name: SHERPA_PACKAGE, main: "index.js" }),
	);
	await Bun.write(
		dir.join("node_modules", SHERPA_PACKAGE, "index.js"),
		"throw new Error('unexpected sherpa initialization failure');",
	);
	const install = spyOn(utils, "ensureRuntimeInstalled").mockResolvedValue(dir.path());
	await expect(loadSherpaRuntime()).rejects.toThrow("unexpected sherpa initialization failure");
	expect(install).toHaveBeenCalledTimes(1);
});

it("cacheOnly refuses a missing runtime without installing it", async () => {
	const install = spyOn(utils, "ensureRuntimeInstalled").mockResolvedValue("");
	spyOn(utils, "isRuntimeInstalled").mockResolvedValue(false);
	await expect(loadSherpaRuntime(undefined, { cacheOnly: true })).rejects.toThrow("runtime is not installed");
	expect(install).not.toHaveBeenCalled();
});
