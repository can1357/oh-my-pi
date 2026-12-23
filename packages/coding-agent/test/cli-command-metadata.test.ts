import { describe, expect, it, spyOn } from "bun:test";
import { type CliConfig, type CommandCtor, type CommandMetadata, renderRootHelp } from "@oh-my-pi/pi-utils/cli";
import { commands } from "../src/cli-commands";
import { getExtraHelpText } from "../src/cli/help-extra";

function captureStdout(render: () => void): string {
	const chunks: string[] = [];
	const stdoutSpy = spyOn(process.stdout, "write").mockImplementation(chunk => {
		chunks.push(String(chunk));
		return true;
	});
	try {
		render();
	} finally {
		stdoutSpy.mockRestore();
	}
	return chunks.join("");
}

describe("CLI command help metadata", () => {
	it("renders the same root help as the loaded command classes", async () => {
		const metadata = new Map<string, CommandMetadata>();
		const constructors = new Map<string, CommandCtor>();
		for (const entry of commands) {
			expect(entry.help, `${entry.name} must provide static help metadata`).toBeDefined();
			if (!entry.help) continue;
			metadata.set(entry.name, entry.help);
			constructors.set(entry.name, await entry.load());
		}

		const base = { bin: "omp", version: "test" };
		const metadataConfig: CliConfig<CommandMetadata> = { ...base, commands: metadata };
		const constructorConfig: CliConfig = { ...base, commands: constructors };
		const metadataRoot = captureStdout(() => renderRootHelp(metadataConfig));
		const constructorRoot = captureStdout(() => renderRootHelp(constructorConfig));
		expect(metadataRoot).toBe(constructorRoot);
	});

	it("renders every launch flag once, without the manual plugin duplicate", () => {
		const launch = commands.find(entry => entry.name === "launch");
		expect(launch?.help).toBeDefined();
		const metadata = new Map<string, CommandMetadata>([["launch", launch!.help!]]);
		const root = captureStdout(() => renderRootHelp({ bin: "omp", version: "test", commands: metadata }));
		for (const name of [
			"fork",
			"session",
			"plugin-dir",
			"trusted-extension",
			"provider-session-id",
			"prompt-cache-key",
		]) {
			expect(root).toContain(`--${name}=<value>`);
		}
		const help = `${root}\n${getExtraHelpText()}`;
		expect(help.match(/--plugin-dir\b/g) ?? []).toHaveLength(1);
	});
});
