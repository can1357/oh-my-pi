import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { startService } from "@oh-my-pi/pi-coding-agent/launch/services";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { cfgLaunchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { ShellFsOp } from "@oh-my-pi/pi-natives";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

let tempDir: string;
let localRoot: string;
let session: ToolSession;

beforeEach(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-url-fs-")));
	const localProtocolOptions = { getArtifactsDir: () => tempDir, getSessionId: () => "bash-url-fs" };
	localRoot = resolveLocalRoot(localProtocolOptions);
	session = {
		cwd: tempDir,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		localProtocolOptions,
		settings: Settings.isolated({
			"bashInterceptor.enabled": false,
		}),
		getClientBridge: () => undefined,
	} as unknown as ToolSession;
});

afterEach(async () => {
	await fs.rm(tempDir, { recursive: true, force: true });
});

const textOf = (result: { content: { type: string; text?: string }[] }) =>
	result.content.find(c => c.type === "text")?.text ?? "";

async function run(command: string, cwd?: string): Promise<{ text: string; isError: boolean | undefined }> {
	const result = await new BashTool(session).execute("call", { command: cwd ? `cd ${cwd} && ${command}` : command });
	return { text: textOf(result), isError: result.isError };
}

/** Writes a node script printing its argv (and `$BODY`) one per line, plus `local://data.txt`; returns the script path. */
async function argvScript(): Promise<string> {
	const script = path.join(tempDir, "argv.js");
	await fs.writeFile(script, "console.log(process.argv.slice(2).concat(process.env.BODY ?? []).join('\\n'));\n");
	await fs.mkdir(path.join(localRoot, "index"), { recursive: true });
	await fs.writeFile(path.join(localRoot, "data.txt"), "payload\n");
	return script;
}

describe("bash internal URLs through the shell filesystem", () => {
	it("resolves variable-composed URLs and redirections at access time, leaving literal text alone", async () => {
		const { text, isError } = await run(
			`scheme=local; printf 'hi\\n' > "$scheme://out.txt"; printf 'more\\n' >> local://out.txt; cat local://out.txt; echo 'local://out.txt'`,
		);
		expect(isError).toBeUndefined();
		expect(text).toContain("hi\nmore\n");
		expect(text).toContain("local://out.txt");
		expect(await fs.readFile(path.join(localRoot, "out.txt"), "utf-8")).toBe("hi\nmore\n");
	});

	it("follows URL symlinks, resolves backed URLs to their physical path, and links host paths to the alias", async () => {
		const { text, isError } = await run(
			"printf 'body\\n' > local://source.txt && ln -s local://source.txt local://link && cat local://link && readlink local://link && realpath local://link && ln -s local://source.txt host-link && cat host-link",
		);
		const physical = await fs.realpath(path.join(localRoot, "source.txt"));
		expect(isError).toBeUndefined();
		expect(text).toContain(`body\n${physical}\n${physical}\nbody`);
		expect(await fs.readlink(path.join(localRoot, "link"))).toBe("local://source.txt");
		expect(await fs.readlink(path.join(tempDir, "host-link"))).toBe(path.join(localRoot, "source.txt"));
	});

	it("runs in a URL working directory with relative paths inside it, and starts programs in the aliased directory", async () => {
		const work = path.join(localRoot, "work");
		await fs.mkdir(work, { recursive: true });
		await fs.writeFile(path.join(work, "in.txt"), "inside\n");
		const script = path.join(tempDir, "cwd.js");
		await fs.writeFile(script, "console.log(process.cwd());\nconsole.log(process.env.PWD);\n");

		const { text, isError } = await run(
			`cat in.txt; printf 'rel\\n' > rel.txt; ls; '${process.execPath}' '${script}'`,
			"local://work",
		);
		expect(isError).toBeUndefined();
		expect(text).toContain("inside");
		expect(text).toContain("rel.txt");
		expect(await fs.readFile(path.join(work, "rel.txt"), "utf-8")).toBe("rel\n");
		// `PWD` must agree with `getcwd()`: a program reading the variable directly cannot open the URL spelling.
		expect(text).toContain(`${work}\n${work}`);
	});

	it.each([
		{
			name: "backed URL arguments become the files they alias; a bare scheme root stays text",
			args: "local://data.txt --index=local://index https://example.com/a.txt 'local://'",
			expected: (root: string) =>
				`${path.join(root, "data.txt")}\n--index=${path.join(root, "index")}\nhttps://example.com/a.txt\nlocal://\n`,
		},
		{
			name: "URLs the provider cannot resolve as written stay the program's own text",
			args: "skill://nope/tool.js 'local://12.log; local://data.txt is the evidence'",
			expected: () => "skill://nope/tool.js\nlocal://12.log; local://data.txt is the evidence\n",
		},
		{
			name: "URLs attached to an option, behind curl's @, and in the environment resolve",
			env: "BODY=local://data.txt ",
			args: "-olocal://data.txt @local://data.txt body=@local://data.txt",
			expected: (root: string) => {
				const data = path.join(root, "data.txt");
				return `-o${data}\n@${data}\nbody=@${data}\n${data}\n`;
			},
		},
	])("$name", async ({ env = "", args, expected }) => {
		const script = await argvScript();
		const { text, isError } = await run(`${env}'${process.execPath}' '${script}' ${args}`);
		expect(isError).toBeUndefined();
		expect(text).toContain(expected(localRoot));
	});

	it.skipIf(process.platform === "win32")("hands omp every URL as written, selectors included", async () => {
		const script = await argvScript();
		await fs.writeFile(path.join(tempDir, "omp"), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, {
			mode: 0o755,
		});
		const { text, isError } = await run(`PATH="$PWD:$PATH" omp read local://data.txt:1-1 --from=local://data.txt`);
		expect(isError).toBeUndefined();
		expect(text).toContain("read\nlocal://data.txt:1-1\n--from=local://data.txt\n");
	});

	it.skipIf(process.platform === "win32")(
		"rewrites URLs for non-omp commands that take omp as an argument, and preserves omp URLs behind wrappers",
		async () => {
			const script = await argvScript();
			const data = path.join(localRoot, "data.txt");
			await fs.writeFile(path.join(tempDir, "omp"), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, {
				mode: 0o755,
			});

			const nonOmp = await run(`'${process.execPath}' '${script}' omp local://data.txt ./omp`);
			expect(nonOmp.isError).toBeUndefined();
			expect(nonOmp.text).toContain(`omp\n${data}\n./omp\n`);

			const wrappedNonOmp = await run(`nice -n 5 '${process.execPath}' '${script}' omp local://data.txt`);
			expect(wrappedNonOmp.isError).toBeUndefined();
			expect(wrappedNonOmp.text).toContain(`omp\n${data}\n`);

			const wrappedOmp = await run(`PATH="$PWD:$PATH" nice -n 5 omp read local://data.txt:1-1`);
			expect(wrappedOmp.isError).toBeUndefined();
			expect(wrappedOmp.text).toContain("read\nlocal://data.txt:1-1\n");

			const envBin = path.join(tempDir, "env");
			await fs.writeFile(envBin, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, {
				mode: 0o755,
			});
			const wrappedOptsOmp = await run(`'${envBin}' -C local://data.txt omp read local://data.txt:1-1`);
			expect(wrappedOptsOmp.isError).toBeUndefined();
			expect(wrappedOptsOmp.text).toContain(`-C\n${data}\nomp\nread\nlocal://data.txt:1-1\n`);
		},
	);

	it("runs a skill's script by URL but refuses the read-only skill directory as a working directory", async () => {
		const skillDir = path.join(tempDir, "skills", "demo");
		await fs.mkdir(skillDir, { recursive: true });
		await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: demo\n---\n");
		await fs.writeFile(path.join(skillDir, "tool.js"), "console.log('tool-ran');\n");
		session = {
			...session,
			skills: [{ name: "demo", baseDir: skillDir, filePath: path.join(skillDir, "SKILL.md") }],
		} as unknown as ToolSession;

		const ran = await run(`'${process.execPath}' skill://demo/tool.js`);
		expect(ran.isError).toBeUndefined();
		expect(ran.text).toContain("tool-ran");

		// The child could write anywhere under its working directory; skill:// refuses mutation.
		const refused = await run(`'${process.execPath}' tool.js`, "skill://demo");
		expect(refused.isError).toBe(true);
		expect(refused.text).toContain("read-only working directory");
	});

	it("fails a redirection into a read-only scheme", async () => {
		expect((await run("printf 'x' > omp://README.md")).isError).toBe(true);
	});
});

describe("bash proc:// and other handler-written URLs", () => {
	let manager: AsyncJobManager;

	beforeEach(() => {
		manager = new AsyncJobManager({});
		session = {
			...session,
			getSessionId: () => tempDir,
			asyncJobManager: manager,
			settings: Settings.isolated({ "bashInterceptor.enabled": false, "launch.enabled": false }),
		} as unknown as ToolSession;
	});

	afterEach(() => manager.dispose());

	it("lists and recursively searches a background job's retained streams", async () => {
		const started = await new BashTool(session).execute("bg", {
			command: "printf 'pipe-needle\\n' | wc -l; printf 'file-needle\\n' > capture.log",
			timeout: 1,
		});
		const id = started.details?.async?.jobId;
		if (!id) throw new Error("expected a background job");
		await manager.waitForAll();

		const streams = `proc://${id}/streams`;
		const found = await run(`rg -nH needle ${streams}`);
		expect(found.text).toContain(`${streams}/1:1:pipe-needle`);
		expect(found.text).toContain(`${streams}/2:1:file-needle`);
		expect(found.isError).toBeUndefined();

		const listed = await run(`ls -1 ${streams}`);
		expect(listed.text.trim().split("\n")).toEqual(["0", "1", "2"]);
		expect(listed.isError).toBeUndefined();
		const root = await run("ls -1 proc://");
		expect(root.text.trim()).toBe(id);
		expect(root.isError).toBeUndefined();

		const filesystem = new InternalUrlFilesystem({ context: { session, cwd: tempDir }, tier: "read" });
		const listingError = async (jobId: string) =>
			(await filesystem.handle({ op: ShellFsOp.ReadDir, path: `proc://${jobId}/streams` })).error?.message;
		expect(await listingError("not-a-job")).toBe("Background job not found: not-a-job");
		const noStreams = manager.register("eval", "not a bash job", async () => "done");
		expect(await listingError(noStreams)).toContain("has no streams: only bash jobs");
		manager.evictCompletedJobs();
		expect(await listingError(id)).toContain("No streams kept:");
	});

	it("omits ambiguous job and service IDs from proc:// shell traversal", async () => {
		cfgLaunchEnabled.override(session.settings, true);
		const daemon = await IsolatedDaemon.create();
		try {
			const collision = manager.register("bash", "colliding job", async () => "traversal-needle", {
				id: "collision",
			});
			const job = manager.register("bash", "unique job", async () => "traversal-needle", { id: "unique-job" });
			const service = "unique-service";
			await manager.waitForAll();
			for (const name of [collision, service]) {
				const started = await startService(session, {
					name,
					command: "printf 'traversal-needle\\n'; sleep 30",
					pty: false,
					ready: { log: "traversal-needle" },
				});
				daemon.track(...started.daemon.pids);
			}

			const filesystem = new InternalUrlFilesystem({ context: { session, cwd: tempDir }, tier: "read" });
			await expect(filesystem.readPrefix(`proc://${collision}`, 64)).rejects.toThrow("is ambiguous");

			const found = await run("rg -H traversal-needle proc://");
			expect(found.text.trim().split("\n").sort()).toEqual([
				`proc://${job}:traversal-needle`,
				`proc://${service}:traversal-needle`,
			]);
			expect(found.isError).toBeUndefined();

			const listed = await run("ls -1 proc://");
			expect(listed.text.trim().split("\n").sort()).toEqual([job, service]);
			expect(listed.isError).toBeUndefined();
		} finally {
			await daemon.dispose();
		}
	});

	it("cancels a background job through a redirect to proc://<id>/kill and shows the handler's answer", async () => {
		const started = await new BashTool(session).execute("bg", { command: "sleep 30", timeout: 1 });
		const id = started.details?.async?.jobId;
		if (!id) throw new Error("expected a background job");

		const { text, isError } = await run(`: > proc://${id}/kill`);
		expect(isError).toBeUndefined();
		expect(manager.getJob(id)?.status).toBe("cancelled");
		expect(text).toContain(`proc://${id}/kill:`);
		expect(text).toContain(`Cancelled background job ${id}`);
	});

	it("fails the command with the handler's reason when it refuses a write, and refuses appends that would replace", async () => {
		const missing = await run(": > proc://nope/kill");
		expect(missing.isError).toBe(true);
		expect(missing.text).toContain("[proc://nope/kill failed: Background job or service not found: nope]");

		// A handler write replaces a stored target whole, so `>>` must not silently drop its content.
		const appended = await run("echo true >> cfg://async/enabled; echo status=$?");
		expect(appended.text).toContain("status=1");
		expect(appended.text).toContain("truncate (>) instead of appending (>>)");
	});
});

describe("bash replies through out://", () => {
	it("carries each closed redirect as a reply, live and in the final result, without touching the output", async () => {
		const frames: unknown[] = [];
		const result = await new BashTool({ ...session, tuiTranscript: true }).execute(
			"call",
			{ command: "printf '**first**\\n' > out://; echo between; echo second >> out://" },
			undefined,
			update => frames.push(update.details),
		);
		expect(textOf(result)).toBe("between\n");
		expect(result.details?.replies).toEqual(["**first**\n", "second\n"]);
		// The first reply reaches the card while the command still runs.
		expect(frames).toContainEqual(expect.objectContaining({ replies: ["**first**\n"] }));
	});

	it("drops an oversize reply instead of showing a truncated one, and refuses reads", async () => {
		const big = await new BashTool({ ...session, tuiTranscript: true }).execute("call", {
			// `yes` rather than /dev/zero, which Windows lacks.
			command: "yes a | head -c 70000 | tr '\\n' a > out://; echo status=$?",
		});
		// Unix spells the rejected write by its errno text; Windows has no EFBIG errno and keeps the code.
		expect(textOf(big)).toMatch(/File too large|EFBIG/);
		expect(textOf(big)).toContain("status=1");
		expect(big.details?.replies).toBeUndefined();
		expect((await run("cat out://; echo status=$?")).text).toContain("status=1");
	});
});
