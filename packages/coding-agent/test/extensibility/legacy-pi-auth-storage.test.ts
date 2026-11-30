import { expect, it } from "bun:test";
import * as path from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

it("legacy AuthStorage creates a fresh agent database while a provider extension reads auth at init", async () => {
	const projectDir = TempDir.createSync("@legacy-pi-auth-storage-");
	const freshAgentDir = projectDir.join("fresh", "agent");
	const envKeys = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"];
	const savedEnv = envKeys.map(key => process.env[key]);
	const extensionPath = path.join(projectDir.path(), "pi-provider-like-plugin", "index.ts");
	await Bun.write(
		extensionPath,
		[
			'import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";',
			'import { AuthStorage } from "@earendil-works/pi-coding-agent";',
			"export default function() {",
			"\tconst stream = createAssistantMessageEventStream();",
			'\tif (AuthStorage.create().get("legacy-auth-missing-provider") !== undefined) throw new Error("Unexpected test credential");',
			'\tif (typeof stream.push !== "function") throw new Error("Invalid assistant message event stream");',
			"}",
		].join("\n"),
	);
	setAgentDir(freshAgentDir);
	try {
		const result = await loadExtensions([extensionPath], projectDir.path());
		expect(result.errors).toEqual([]);
		expect(result.extensions).toHaveLength(1);
		expect(await Bun.file(path.join(freshAgentDir, "agent.db")).exists()).toBe(true);
	} finally {
		envKeys.forEach((key, i) => {
			if (savedEnv[i] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[i];
		});
		__resetDirsFromEnvForTests();
		projectDir.removeSync();
	}
});
