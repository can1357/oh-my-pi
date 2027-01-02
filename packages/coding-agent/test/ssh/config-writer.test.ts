import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { addSSHHost, readSSHConfigFile, removeSSHHost } from "../../src/ssh/config-writer";

describe("ssh.json concurrent changes (#25407)", () => {
	let dir: TempDir;
	let filePath: string;
	beforeEach(() => {
		dir = TempDir.createSync("omp-ssh-config-");
		// The first write also has to create the config directory.
		filePath = path.join(dir.path(), "agent", "ssh.json");
	});
	afterEach(() => dir.remove());

	const hostNames = async () => Object.keys((await readSSHConfigFile(filePath)).hosts ?? {}).sort();

	it("keeps both hosts when two adds race", async () => {
		await Promise.all([
			addSSHHost(filePath, "alpha", { host: "192.0.2.1" }),
			addSSHHost(filePath, "bravo", { host: "192.0.2.2" }),
		]);
		expect(await hostNames()).toEqual(["alpha", "bravo"]);
	});

	it("applies both changes when a remove races an add", async () => {
		await addSSHHost(filePath, "alpha", { host: "192.0.2.1" });
		await Promise.all([removeSSHHost(filePath, "alpha"), addSSHHost(filePath, "bravo", { host: "192.0.2.2" })]);
		expect(await hostNames()).toEqual(["bravo"]);
	});

	it("reports the duplicate when two adds of the same name race", async () => {
		const results = await Promise.allSettled([
			addSSHHost(filePath, "alpha", { host: "192.0.2.1" }),
			addSSHHost(filePath, "alpha", { host: "192.0.2.2" }),
		]);
		const errors = results.flatMap(result => (result.status === "rejected" ? [String(result.reason)] : []));
		expect(errors).toEqual([expect.stringContaining('"alpha" already exists')]);
	});
});
