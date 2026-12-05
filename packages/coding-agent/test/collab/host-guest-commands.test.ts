/**
 * Contract: a full-control guest's `/command` prompt runs on the host as typed input would, announced
 * to every participant, instead of reaching the model as literal text. Whatever a command makes for
 * the model is sent as the guest's own prompt; commands that only have a host terminal UI are refused
 * to that guest by name; `collab.guestCommands: false` restores literal prompts.
 */
import { afterEach, expect, it, mock, spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { cleanupCollab, guestContext, hostFixture, onCleanup, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(async () => {
	await cleanupCollab();
	mock.restore();
});

interface Prompted {
	customType: string;
	content: unknown;
	details?: unknown;
}

type RunLocalCommand = (text: string, onRouted?: () => void) => Promise<string | undefined>;

function commandHost(settings: Record<string, unknown> = {}, runLocalCommand: RunLocalCommand = async () => undefined) {
	installInMemoryRelay();
	const { ctx, seen } = hostFixture();
	const prompted: Prompted[] = [];
	Object.assign(ctx, { settings: Settings.isolated(settings), skillCommands: new Map() });
	Object.assign(ctx.sessionManager, { getAdditionalDirectories: () => [] });
	Object.assign(ctx.session, {
		promptCustomMessage: async (message: Prompted) => {
			prompted.push(message);
			return true;
		},
		runLocalCommand,
		slashCommands: [],
		promptTemplates: [{ name: "review", description: "", content: "Review $1 carefully", source: "(user)" }],
	});
	/** Notices other than guests joining. */
	const commandNotices = () => seen.notices.filter(notice => !notice.endsWith(" joined the collab session"));
	return { ctx, prompted, commandNotices };
}

async function joined(ctx: Parameters<typeof startHost>[0], name: string, writer: boolean) {
	const guest = (await startHost(ctx)).join(name, writer);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), `${name} was never welcomed`);
	return guest;
}

const welcome = (frames: CollabFrame[]) => frames.find(frame => frame.t === "welcome");
const errors = (frames: CollabFrame[]) => frames.flatMap(frame => (frame.t === "error" ? [frame.message] : []));
const notices = (frames: CollabFrame[]) =>
	frames.flatMap(frame => (frame.t === "event" && frame.event.type === "notice" ? [frame.event.message] : []));

it("runs a writer's prompt template as that writer's prompt, announced to every participant", async () => {
	const { ctx, prompted } = commandHost();
	const host = await startHost(ctx);
	const alice = host.join("alice", true);
	const bob = host.join("bob", false);
	await waitFor(() => !!welcome(alice.frames) && !!welcome(bob.frames), "the guests were never welcomed");
	expect(welcome(alice.frames)).toMatchObject({ commands: true });
	expect(welcome(bob.frames)).not.toHaveProperty("commands");

	alice.socket.send({ t: "prompt", text: "/review auth.ts" });
	await waitFor(() => prompted.length > 0, "the template never reached the session");
	expect(prompted).toEqual([
		{
			customType: "collab-prompt",
			content: "Review auth.ts carefully",
			display: true,
			details: { from: "alice" },
			attribution: "user",
		} as Prompted,
	]);
	await waitFor(() => notices(bob.frames).includes("alice ran /review"), "a reader never saw who ran the command");

	// A view-only link still cannot drive the session through a command.
	bob.socket.send({ t: "prompt", text: "/review secrets.ts" });
	await waitFor(() => errors(bob.frames).length > 0, "the read-only guest's command was never refused");
	expect(errors(bob.frames)).toEqual(["prompting is disabled on a read-only link"]);
	expect(prompted).toHaveLength(1);
}, 20_000);

it("refuses a command that only the host's terminal can run, naming it, without prompting the model", async () => {
	const { ctx, prompted, commandNotices } = commandHost();
	const alice = await joined(ctx, "alice", true);

	alice.socket.send({ t: "prompt", text: "/exit" });
	await waitFor(() => errors(alice.frames).length > 0, "the terminal-only command was never refused");
	expect(errors(alice.frames)).toEqual(["/exit needs the host's terminal UI and cannot be run by a collab guest"]);
	expect(prompted).toEqual([]);
	expect(commandNotices()).toEqual([]);
}, 20_000);

it("shows a builtin's text output to every participant instead of prompting the model", async () => {
	const { ctx, prompted, commandNotices } = commandHost();
	const alice = await joined(ctx, "alice", true);

	alice.socket.send({ t: "prompt", text: "/dirs" });
	await waitFor(
		() => notices(alice.frames).some(notice => notice.startsWith("Workspace directories")),
		"the command's output never reached the guest",
	);
	expect(commandNotices()).toEqual(["alice ran /dirs", "Workspace directories:\n  /tmp (working directory)"]);
	expect(prompted).toEqual([]);
}, 20_000);

it("sends a custom command's prompt as the guest's prompt rather than as the host user's input", async () => {
	const ran: string[] = [];
	const { ctx, prompted, commandNotices } = commandHost({}, async (text: string, onRouted?: () => void) => {
		ran.push(text);
		onRouted?.();
		return "Explain the staged diff";
	});
	const alice = await joined(ctx, "alice", true);

	alice.socket.send({ t: "prompt", text: "/explain staged" });
	await waitFor(() => prompted.length > 0, "the command's prompt never reached the session");
	expect(ran).toEqual(["/explain staged"]);
	expect(prompted).toMatchObject([
		{ customType: "collab-prompt", content: "Explain the staged diff", details: { from: "alice" } },
	]);
	expect(commandNotices()).toEqual(["alice ran /explain"]);
}, 20_000);

it("sends slash prompts to the model verbatim when collab.guestCommands is off", async () => {
	const { ctx, prompted, commandNotices } = commandHost({ "collab.guestCommands": false });
	const alice = await joined(ctx, "alice", true);
	expect(welcome(alice.frames)).not.toHaveProperty("commands");

	alice.socket.send({ t: "prompt", text: "/review auth.ts" });
	await waitFor(() => prompted.length > 0, "the prompt never reached the session");
	expect(prompted).toMatchObject([{ customType: "collab-prompt", content: "/review auth.ts" }]);
	expect(commandNotices()).toEqual([]);
}, 20_000);

it("forwards an omp guest's host-only builtin to a host that runs guest commands", async () => {
	// The guest writes its replica session file; keep it off disk.
	spyOn(Bun, "write").mockResolvedValue(0);
	spyOn(fsp, "rename").mockResolvedValue(undefined);
	const { ctx, prompted, commandNotices } = commandHost();
	const { host } = await startHost(ctx);
	const local = guestContext();
	const guest = new CollabGuestLink(local);
	onCleanup(() => guest.leave("test cleanup").catch(() => {}));
	await guest.join(host.link);
	expect(guest.hostRunsCommands).toBe(true);

	expect(await executeBuiltinSlashCommand("/dirs", { ctx: local })).toBe(true);
	await waitFor(() => commandNotices().some(notice => notice.endsWith(" ran /dirs")), "the host never ran /dirs");
	expect(prompted).toEqual([]);
}, 20_000);
