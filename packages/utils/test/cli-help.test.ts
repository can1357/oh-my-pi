import { expect, it, spyOn } from "bun:test";
import { Args, Command, type CommandEntry, Flags, run } from "../src/cli";

class GoodCommand extends Command {
	static description = "prints good things";
	static flags = {
		verbose: Flags.boolean({ description: "be loud" }),
	};
	async run(): Promise<void> {}
}

class BenchLikeCommand extends Command {
	static description = "benchmark models";
	static args = {
		models: Args.string({ description: "model selectors", required: true, multiple: true }),
	};
	static flags = {
		runs: Flags.integer({ description: "requests per model", default: 10 }),
	};
	async run(): Promise<void> {
		await this.parse(BenchLikeCommand);
	}
}

const bench = [{ name: "bench", load: async () => BenchLikeCommand }];
const usage = "$ omp bench MODELS... [FLAGS]";

async function runCli(argv: string[], commands: CommandEntry[], channel: "stdout" | "stderr" = "stdout") {
	const output: string[] = [];
	const exitCode = process.exitCode;
	const spy = spyOn(process[channel], "write").mockImplementation(chunk => {
		output.push(String(chunk));
		return true;
	});
	try {
		await run({ bin: "omp", version: "0.0.0", argv, commands });
		return { text: output.join(""), exitCode: process.exitCode };
	} finally {
		spy.mockRestore();
		process.exitCode = exitCode ?? 0;
	}
}

it("loads only the requested command for per-command help", async () => {
	let unrelatedLoaded = false;
	const broken = async () => {
		unrelatedLoaded = true;
		throw new Error("unrelated command loaded");
	};
	const { text } = await runCli(
		["good", "--help"],
		[
			{ name: "good", load: async () => GoodCommand },
			{ name: "broken", load: broken },
		],
	);
	expect(unrelatedLoaded).toBe(false);
	expect(text).toContain("prints good things");
	expect(text).toContain("--verbose");
});

it("does not treat --help after the options separator as command help", async () => {
	let ran = false;
	class TrailingHelpCommand extends Command {
		static description = "records execution";
		async run(): Promise<void> {
			ran = true;
		}
	}
	const commands: CommandEntry[] = [{ name: "run", load: async () => TrailingHelpCommand }];

	await run({ bin: "omp", version: "0.0.0", argv: ["run", "--", "--help"], commands });

	expect(ran).toBe(true);
});

it("delegates help detection to commands that parse values", async () => {
	let ran = false;
	class ValueAwareCommand extends Command {
		static description = "records execution";
		static isHelpRequest(argv: readonly string[]) {
			return argv.at(-1) === "--help" && !argv.includes("--prompt");
		}
		async run(): Promise<void> {
			ran = true;
		}
	}
	const commands: CommandEntry[] = [{ name: "run", load: async () => ValueAwareCommand }];

	await run({ bin: "omp", version: "0.0.0", argv: ["run", "--prompt", "--help"], commands });

	expect(ran).toBe(true);
});

it("renders static root help without loading command modules", async () => {
	let loads = 0;
	const load = async () => {
		loads++;
		throw new Error("runtime graph loaded");
	};
	const { text } = await runCli(
		["--help"],
		[
			{
				name: "launch",
				load,
				help: { hidden: true, flags: { model: Flags.string({ description: "model selector" }) } },
			},
			{ name: "good", load, help: { description: "prints good things" } },
		],
	);
	expect(loads).toBe(0);
	expect(text).toContain("--model=<value>");
	expect(text).toContain("good  prints good things");
});

it("preserves constructable commands for custom help callbacks", async () => {
	const commands = [{ name: "good", load: async () => GoodCommand, help: { description: "static summary" } }];
	let received: Command | undefined;
	await run({
		bin: "omp",
		version: "0.0.0",
		argv: ["--help"],
		commands,
		help: config => {
			const Good = config.commands.get("good");
			if (Good) received = new Good([], config);
		},
	});
	expect(received).toBeInstanceOf(GoodCommand);
});

it.each([
	[[], "Missing required argument: models"],
	[["--unknown"], "Unknown option '--unknown'"],
] as const)("prints a concise usage error for %j (#5369)", async (args, error) => {
	const result = await runCli(["bench", ...args], bench, "stderr");
	expect(result.exitCode).toBe(1);
	expect(result.text).toContain(`error: ${error}`);
	expect(result.text).toContain(usage);
	expect(result.text).not.toContain("dist/cli.js");
});

it("renders a required variadic arg without optional brackets (#5369)", async () => {
	const { text } = await runCli(["bench", "--help"], bench);
	expect(text).toContain(usage);
	expect(text).not.toContain("[MODELS]");
});
