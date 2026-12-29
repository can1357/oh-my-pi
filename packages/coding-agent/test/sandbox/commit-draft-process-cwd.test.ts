/**
 * The eval `commit.draft()` check of the eval process's directory against the session's: a contained
 * cell reports that directory itself, so the host must not probe a place outside the workspace for it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { SandboxRuntime } from "@oh-my-pi/pi-coding-agent/sandbox/runtime";
import { cfgSandboxEnabled } from "@oh-my-pi/pi-coding-agent/sandbox/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	type ContainedSandboxTest,
	beginContainedSandboxTest,
	containedToolSession,
	endContainedSandboxTest,
	git,
	outcome,
	SANDBOX_SUPPORTED,
} from "../helpers/sandbox-test-state";

let test: ContainedSandboxTest;
let other: string;

beforeEach(async () => {
	test = await beginContainedSandboxTest("commit-draft-process-cwd");
	// A draft spawns nothing: a supported probe is enough for the eval scope to apply on any host.
	SandboxRuntime.resetForTest(SANDBOX_SUPPORTED);
	other = path.join(test.workspace, "other");
	fs.mkdirSync(other);
	for (const dir of [test.workspace, other, test.outside]) {
		git(dir, "init", "-q", "-b", "main");
		fs.writeFileSync(path.join(dir, "seed.txt"), "seed\n");
		git(dir, "add", "seed.txt");
		git(dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "seed");
	}
});

afterEach(async () => {
	await endContainedSandboxTest(test);
});

/** What the model sees of `commit.draft()` in the workspace from a cell whose process directory is `processCwd`. */
function draftFrom(processCwd: string, repo?: string): Promise<string> {
	const session: ToolSession = {
		...containedToolSession(test),
		getSessionSpawns: () => null,
		getAgentId: () => "Main",
	};
	const helper = createCommitPrelude(session);
	return outcome(
		helper.invoke(
			{ action: "draft", processCwd, ...(repo === undefined ? {} : { repo }) },
			{ session, toolCallId: "test" },
		),
	);
}

describe("commit.draft() process directory", () => {
	it("refuses a process directory in another repository when the eval is not contained", async () => {
		cfgSandboxEnabled.set(test.settings, false);

		const text = await draftFrom(other);

		expect(text).toContain("absolute `repo`");
		expect(text).toContain(`${test.workspace} from ${test.workspace}, ${other} from ${other}`);
	});

	it("refuses a process directory in another repository inside the workspace when contained", async () => {
		const text = await draftFrom(other);

		expect(text).toContain("absolute `repo`");
		expect(text).toContain(`${other} from ${other}`);
	});

	it("ignores a process directory outside the workspace when contained: no refusal, no outside root named", async () => {
		const text = await draftFrom(test.outside);

		expect(text).not.toContain("absolute `repo`");
		expect(text).not.toContain(test.outside);
		expect(text).toContain("HEAD ");
	});

	it("ignores a relative repo that leaves the workspace from an inside process directory when contained", async () => {
		const text = await draftFrom(other, path.relative(other, test.outside));

		expect(text).not.toContain("absolute `repo`");
		expect(text).not.toContain("different places");
	});

	it("ignores a process directory reached through a symlink out of the workspace when contained", async () => {
		const link = path.join(test.workspace, "link");
		fs.symlinkSync(test.outside, link);

		const text = await draftFrom(link);

		expect(text).not.toContain("absolute `repo`");
		expect(text).not.toContain(test.outside);
	});
});
