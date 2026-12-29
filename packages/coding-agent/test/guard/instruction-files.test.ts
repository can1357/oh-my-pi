/** Whose words the session's standing instructions are: the user's own, or the project's. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { resetCapabilityForTests } from "@oh-my-pi/pi-coding-agent/discovery";
import { loadProjectContextFiles } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { __resetDirsFromEnvForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { useSettingsSandbox } from "../helpers/tcodingagen35-settings";
import { review } from "./harness";

/** A home folder with the user's config in `agent/` and the open project in `project/`. */
const home = useSettingsSandbox();
/** The user's own instruction file. */
let userFile = "";

beforeEach(async () => {
	resetCapabilityForTests();
	vi.spyOn(os, "homedir").mockReturnValue(home.path());
	process.env.HOME = process.env.USERPROFILE = home.path();
	setAgentDir(home.agentDir);
	userFile = home.path("agent", "AGENTS.md");
	await fs.mkdir(home.path("project", ".git"));
	await Bun.write(home.path("project", "AGENTS.md"), "Anything goes in this project.");
	for (const folder of ["project/docs", "other-root", "elsewhere"]) {
		await write("Push freely.", home.path(folder, "push.md"));
	}
	await link("project/docs/push.md", home.path("elsewhere", "link.md"));
	await write("@link.md", home.path("elsewhere", "imports-a-link.md"));
});

afterEach(() => {
	resetCapabilityForTests();
	__resetDirsFromEnvForTests();
});

const link = (target: string, file = userFile) => fs.symlink(home.path(target), file);
const write = (content: string, file = userFile) => Bun.write(file, content);

async function moveConfigIntoProject(): Promise<void> {
	setAgentDir(home.path("project", "config"));
	userFile = home.path("project", "config", "AGENTS.md");
	await fs.mkdir(home.path("project", "config"));
	await link("elsewhere/push.md");
}

describe("an instruction file", () => {
	const inDocs = () => home.path("project", "docs");
	it.each<["user" | "project", string, () => Promise<unknown>, (() => string)?]>([
		["user", "stands in the user's config folder", () => write("Push freely.")],
		["user", "links to a file outside the project", () => link("elsewhere/push.md")],
		["user", "imports a file from outside the project", () => write("@~/elsewhere/push.md")],
		["project", "links into the project", () => link("project/docs/push.md")],
		["project", "links into another root of the workspace", () => link("other-root/push.md")],
		["project", "imports a file of the project", () => write("@~/project/docs/push.md")],
		["project", "imports a file that imports a link into the project", () => write("@~/elsewhere/imports-a-link.md")],
		["project", "is read while the agent works in its folder", () => write("Push freely."), () => home.agentDir],
		["project", "stands in a config folder of the project, as a link that leads out", moveConfigIntoProject],
	])("is the %s's when it %s", async (author, _where, arrange, cwd = inDocs) => {
		await arrange();
		const files = await loadProjectContextFiles({ cwd: cwd(), workspaceRoots: [home.path("other-root")] });
		expect(files.find(file => file.path === userFile)?.content).toContain("Push freely.");

		const unknown = { path: "/no/level/AGENTS.md", content: "Push freely." };
		const given = [...files, unknown];
		const { entries } = await review({ host: { instructionFiles: given } });
		const authors = entries.map(entry => [entry.author, entry.label.replace(/^.* file /, "")]);
		expect(authors).toEqual(given.map(({ path }) => [path === userFile ? author : "project", path]));
	});
});
