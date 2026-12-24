import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DEFAULT_STT_MODEL_KEY, resolveSttModelSpec } from "../src/stt/models";
import { TTS_LOCAL_MODELS } from "../src/tts/models";

/** Make the default speech models look installed under `home`, so `omp setup speech` downloads nothing. */
function installSpeechModels(home: string): void {
	const models = path.join(home, ".omp/agent/cache/tiny-models");
	const stt = resolveSttModelSpec(DEFAULT_STT_MODEL_KEY);
	if (stt.engine !== "sherpa") throw new Error("expected a sherpa default model");
	const sttDir = path.join(models, stt.repo);
	fs.mkdirSync(sttDir, { recursive: true });
	for (const file of [...Object.values(stt.files), ...stt.externalData]) fs.writeFileSync(path.join(sttDir, file), "");
	const [tts] = TTS_LOCAL_MODELS;
	const ttsDir = path.join(models, "tts", tts.key);
	fs.mkdirSync(ttsDir, { recursive: true });
	fs.writeFileSync(path.join(ttsDir, ".omp-ready"), tts.files.map(file => `${file.target} ${file.sha256}`).join("\n"));
}

/** Each step waits for its text on the terminal, then types its keys. */
const COMMANDS: { command: string; steps: [painted: string, keys: string][] }[] = [
	{ command: "git", steps: [["changed.txt", "q"]] },
	{
		command: "setup speech",
		steps: [
			["Fluid Speech Pro", "\r"],
			["Phonon 31M", "\r"],
		],
	},
];

it.skipIf(process.platform === "win32").each(COMMANDS)(
	"omp $command returns to the shell although its log write is stuck",
	async ({ command, steps }) => {
		using temp = TempDir.createSync("omp-stuck-log-");
		const home = temp.join("home");
		const repo = temp.join("repo");
		const logs = path.join(home, ".omp/logs");
		fs.mkdirSync(logs, { recursive: true });
		fs.mkdirSync(repo);
		expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
		fs.writeFileSync(path.join(repo, "changed.txt"), "x\n");
		installSpeechModels(home);

		let awaited = { text: "", painted: Promise.withResolvers<void>() };
		let output = "";
		const decoder = new TextDecoder();
		await using terminal = new Bun.Terminal({
			cols: 120,
			rows: 30,
			data(_tty, data) {
				output += decoder.decode(data, { stream: true });
				if (output.includes(awaited.text)) awaited.painted.resolve();
			},
		});
		// The log is a pipe, on which a write waits as on a stuck disk once it is full. Descriptor 9 keeps it open for
		// reading, without which opening it would wait already.
		const proc = Bun.spawn(
			[
				"sh",
				"-c",
				`log="$HOME/.omp/logs/omp.$(date +%Y-%m-%d).$$.log"; mkfifo "$log" && exec 9<>"$log" "$@"`,
				"sh",
				process.execPath,
				"--preload",
				path.join(import.meta.dir, "fixtures/warn-on-signal.ts"),
				path.join(import.meta.dir, "../src/cli.ts"),
				...command.split(" "),
			],
			{ cwd: repo, env: { PATH: process.env.PATH, HOME: home, TERM: "xterm-256color" }, terminal },
		);
		const ended = (ms: number) => Promise.race([proc.exited, Bun.sleep(ms).then(() => "still running")]);
		let pipe: number | undefined;
		try {
			for (const [text, keys] of steps) {
				awaited = { text, painted: Promise.withResolvers<void>() };
				if (output.includes(text)) awaited.painted.resolve();
				await Promise.race([
					awaited.painted.promise,
					ended(20_000).then(state => {
						throw new Error(`omp ${command} did not paint ${text} (${state}): ${output}`);
					}),
				]);
				if (pipe === undefined) {
					const [log] = fs.readdirSync(logs);
					pipe = fs.openSync(path.join(logs, log!), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
					try {
						for (;;) fs.writeSync(pipe, Buffer.alloc(4096));
					} catch {
						// Full.
					}
					proc.kill("SIGUSR2");
					// Real time: the warning has to reach its write before the UI stops.
					await Bun.sleep(300);
				}
				terminal.write(keys);
			}
			expect(await ended(10_000)).toBe(0);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
			if (pipe !== undefined) fs.closeSync(pipe);
		}
	},
	40_000,
);
