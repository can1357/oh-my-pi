import { expect, it, vi } from "bun:test";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import type { ForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-store";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resumeThroughCli, writeSessionFile } from "./helpers/Ucodingagen27";

const SCHEMA = ["--output-schema", '{"type":"object"}', "q"];

it("refuses the native session picker in a schema launch with saved sessions", async () => {
	using temp = TempDir.createSync("omp-schema-picker-");
	await writeSessionFile(temp, "existing-session");
	const selectSession = vi.fn(async () => null);
	const { stdout, thrown } = await resumeThroughCli(temp, undefined, selectSession, { extraArgs: SCHEMA });
	expect(selectSession).not.toHaveBeenCalled();
	expect(stdout).toBe("");
	expect(thrown).toEqual(
		new CliUsageError("--output-schema cannot open the session picker; pass a session id to --resume."),
	);
}, 15_000);

it("refuses the foreign import picker in a schema launch", async () => {
	using temp = TempDir.createSync("omp-schema-foreign-picker-");
	const store: ForeignSessionStore = {
		source: "claude",
		list: async () => [
			{ source: "claude", id: "s", path: "/tmp/s", cwd: "/tmp", created: new Date(0), modified: new Date(0) },
		],
		load: async () => {
			throw new Error("imported");
		},
	};
	const selectSession = vi.fn(async () => null);
	const { stdout, thrown } = await resumeThroughCli(temp, undefined, selectSession, {
		leading: ["--from-claude"],
		extraArgs: SCHEMA,
		createForeignSessionStore: () => store,
	});
	expect(selectSession).not.toHaveBeenCalled();
	expect(stdout).toBe("");
	expect(thrown).toEqual(
		new CliUsageError(
			"--output-schema cannot open the session picker; import with plain `omp --from-claude` first, then pass its id to --resume.",
		),
	);
}, 15_000);
