import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import { createDraft } from "@oh-my-pi/pi-coding-agent/commit/selective/draft";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { quotePosixArgv } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { evalToolSandbox } from "../helpers/codingagen-11";
import { commitFiles, git, initRepo } from "../helpers/tcodingagen38";

// Needs a built ovnfs and permission to mount a private checkout filesystem.
const binary = Bun.env.PI_TEST_OVNFS;

describe.skipIf(!binary)("ovnfs daemon change tracking", () => {
	const sandbox = evalToolSandbox("ovt", { trackFileChanges: true });

	it("journals sh() apply and preselects only the direct pull's edits in a mid-cell draft", async () => {
		if (!binary) throw new Error("PI_TEST_OVNFS is required");
		const base = await fs.realpath(sandbox.dir());
		const root = path.join(base, "repo");
		const mount = path.join(base, "mnt");
		const command = [binary, "--state", path.join(base, "state"), "--mount", mount];
		const checkout = path.join(mount, "work");
		const artifacts = path.join(base, "artifacts");
		const journal = ChangeJournal.at(artifacts);
		await fs.mkdir(root);
		await initRepo(root);
		await commitFiles(root, { "apply.txt": "before apply\n", "pull.txt": "before pull\n" });
		const session = sandbox.session(
			{},
			{
				cwd: root,
				getArtifactsDir: () => artifacts,
				recordFileChange: ({ tool, path, before, after }) =>
					journal.recordChange({ agent: "Main", tool, path, before, after }),
			},
		);
		const commit = createCommitPrelude(session);
		session.getEvalPreludes = () => [commit];
		const tool = new EvalTool(session);

		try {
			await $`${command} new ${root} --name work`.quiet();
			await Bun.write(path.join(checkout, "apply.txt"), "from checkout\n");
			const apply = await tool.execute("apply", {
				language: "js",
				code: `await sh(${JSON.stringify(quotePosixArgv([...command, "apply", "work"]))});`,
			});
			expect(apply.isError).not.toBe(true);
			expect(apply.details?.changes?.map(change => change.args?.path)).toEqual([path.join(root, "apply.txt")]);
			const draft = await createDraft({ cwd: root, journal, caller: "Main" });
			expect(draft.selection()).toMatchObject([{ path: "apply.txt", after: { text: "from checkout\n" } }]);

			await Bun.write(path.join(root, "pull.txt"), "from folder\n");
			const pull = await tool.execute("pull", {
				language: "js",
				code: [
					`const proc = Bun.spawnSync(${JSON.stringify([...command, "pull", "work"])});`,
					"if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());",
					`const draft = await commit.draft({ repo: ${JSON.stringify(checkout)}, silent: true });`,
					'await draft.commit("chore: pulled folder edit", { silent: true });',
				].join("\n"),
			});
			if (pull.isError) {
				throw new Error(pull.content.flatMap(item => (item.type === "text" ? [item.text] : [])).join("\n"));
			}
			expect(pull.details?.changes?.map(change => change.args?.path)).toEqual([path.join(checkout, "pull.txt")]);
			expect(await git(checkout, ["show", "--format=", "--name-only", "HEAD"])).toBe("pull.txt\n");
			expect(await git(checkout, ["show", "HEAD:apply.txt"])).toBe("before apply\n");

			const directPath = path.join(checkout, "direct.txt");
			const direct = await tool.execute("direct", {
				language: "js",
				code: `await Bun.write(${JSON.stringify(directPath)}, "direct\\n");`,
			});
			expect(direct.isError).not.toBe(true);
			expect(direct.details?.changes?.map(change => change.args?.path)).toEqual([directPath]);
			const checkoutDraft = await createDraft({ cwd: checkout, journal, caller: "Main" });
			expect(checkoutDraft.selection().map(change => change.path)).toEqual(["direct.txt"]);
		} finally {
			await $`${command} stop`.quiet().nothrow();
		}
	}, 60_000);
});
