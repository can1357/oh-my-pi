import { describe, expect, test } from "bun:test";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import { usePluginEnv, writeLock, writeManifest, writePackage } from "./helpers/tcodingagen39-plugin-install";

const NAME = "legacy-plugin";
const okSource = "export default function() {}\n";
const piTuiSource = 'import { Text } from "@earendil-works/pi-tui";\nexport default function() { new Text(""); }\n';

// #23995: an omp upgrade can break an extension that loaded when it was installed.
describe("PluginManager.doctor extension loading", () => {
	const env = usePluginEnv();

	async function extensionChecks(omp: Record<string, unknown>, options: { enabled: boolean }) {
		await writeManifest(env, { [NAME]: "1.0.0" });
		await writeLock(env, NAME, "1.0.0", options.enabled);
		await writePackage(env, NAME, { version: "1.0.0", omp }, { "ok.ts": okSource, "broken.ts": piTuiSource });
		const checks = await new PluginManager(env.root).doctor();
		return checks.filter(check => check.name.startsWith(`plugin:${NAME}:extension:`));
	}

	test("reports only the entries that cannot load, with the loader's reason", async () => {
		const checks = await extensionChecks({ extensions: ["./ok.ts", "./broken.ts"] }, { enabled: true });

		expect(checks).toEqual([
			{
				name: `plugin:${NAME}:extension:./broken.ts`,
				status: "error",
				message: expect.stringContaining('imports "@earendil-works/pi-tui"'),
			},
		]);
	});

	test("loads extensions of default features but not of features left off", async () => {
		const features = {
			on: { default: true, extensions: ["./broken.ts"] },
			off: { extensions: ["./missing.ts"] },
		};

		const checks = await extensionChecks({ features }, { enabled: true });

		expect(checks.map(check => check.name)).toEqual([`plugin:${NAME}:extension:./broken.ts`]);
	});

	test("checks a disabled plugin's files without running its code", async () => {
		const checks = await extensionChecks({ extensions: ["./broken.ts", "./missing.ts"] }, { enabled: false });

		expect(checks).toEqual([
			{
				name: `plugin:${NAME}:extension:./missing.ts`,
				status: "error",
				message: 'Extension entry "./missing.ts" not found',
			},
		]);
	});
});
