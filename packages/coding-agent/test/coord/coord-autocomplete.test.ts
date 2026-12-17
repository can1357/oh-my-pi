/**
 * `/motion` and `/mutex` argument completion, through the real composer: a typed `#2` must complete
 * to the motion, not open the GitHub reference menu, and Enter must submit the command at once.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRoot, effect, type UiNode } from "@oh-my-pi/pi-tui";
import { CoordLink, setCoordLinkForTests } from "../../src/coord/link";
import type { CoordMotion, CoordState } from "../../src/coord/protocol";
import { hiddenMotions } from "../../src/coord/widget";
import { PromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import { BUILTIN_SLASH_COMMANDS } from "../../src/slash-commands/builtin-registry";
import { buildMotionArgumentCompletions } from "../../src/slash-commands/builtin-completions";
import { Composer } from "../../src/ui/composer";
import { LocalCoordRoom } from "../fixtures/coord-room";
import { delivered } from "../fixtures/local-module-daemon";
import { typeKeys as type } from "../helpers/tcodingagen30-composer";

let room: LocalCoordRoom;
const links: CoordLink[] = [];

async function session(pid: number, title: string): Promise<CoordLink> {
	const link = new CoordLink({ connect: async () => room.as(pid), pid, replyMs: 200 });
	links.push(link);
	link.announce({ title, voter: true });
	await link.ready();
	return link;
}

/** Keys the popup offers. */
function offers(node: UiNode, value: string): boolean {
	return node.kind === "item" ? node.key() === value : node.children().some(child => offers(child, value));
}

function offered(composer: Composer, value: string): Promise<void> {
	const ready = Promise.withResolvers<void>();
	const stop = createRoot(dispose => {
		effect(() => {
			if (offers(composer.node, value)) ready.resolve();
		});
		return dispose;
	});
	return ready.promise.finally(stop);
}

function composerFor(sent: string[]): Composer {
	const commands = BUILTIN_SLASH_COMMANDS.filter(command => command.name === "motion" || command.name === "mutex");
	return new Composer({
		autocomplete: new PromptActionAutocompleteProvider(commands, process.cwd(), []),
		onSubmit: text => sent.push(text),
	});
}

beforeEach(() => {
	room = new LocalCoordRoom();
});

afterEach(() => {
	setCoordLinkForTests(undefined);
	hiddenMotions.showAll();
	for (const link of links.splice(0)) link.stop();
});

describe("/motion and /mutex arguments in the composer", () => {
	it("completes a typed `#<id>` to the motion and Enter submits the command as typed", async () => {
		const mover = await session(100, "deploy run");
		const self = await session(200, "this one");
		setCoordLinkForTests(self);
		const motion = await mover.move("Main", "reboot the build host");
		await delivered();

		const sent: string[] = [];
		const composer = composerFor(sent);
		type(composer, `/motion aye #${motion.id}`);
		await offered(composer, `aye #${motion.id} `);
		type(composer, "\r");
		expect(sent).toEqual([`/motion aye #${motion.id}`]);
	});

	it("offers the motions after the verb, and Tab completes the one picked", async () => {
		const mover = await session(100, "deploy run");
		const self = await session(200, "this one");
		setCoordLinkForTests(self);
		const motion = await mover.move("Main", "reboot the build host");
		await delivered();

		const sent: string[] = [];
		const composer = composerFor(sent);
		type(composer, "/motion nay #");
		await offered(composer, `nay #${motion.id} `);
		type(composer, "\t");
		expect(composer.text()).toBe(`/motion nay #${motion.id} `);
		type(composer, "no, the build is running", "\r");
		expect(sent).toEqual([`/motion nay #${motion.id} no, the build is running`]);
	});

	it("completes a held mutex's name and Enter submits the release as typed", async () => {
		const holder = await session(100, "bench run");
		const self = await session(200, "this one");
		setCoordLinkForTests(self);
		await holder.acquire("gpu", "Main");
		await delivered();

		const sent: string[] = [];
		const composer = composerFor(sent);
		type(composer, "/mutex release gpu");
		await offered(composer, "release gpu ");
		type(composer, "\r");
		expect(sent).toEqual(["/mutex release gpu"]);
	});
});

describe("motion id completions", () => {
	const motion = (id: string, over: Partial<CoordMotion> = {}): CoordMotion => ({
		id,
		pid: 100,
		agent: "Main",
		text: `motion ${id}`,
		since: 1,
		voters: [200],
		ballots: [],
		...over,
	});
	const state: CoordState = {
		mutexes: [],
		instances: [],
		motions: [
			motion("2"),
			motion("20"),
			motion("3", { pid: 200, voters: [100] }),
			motion("4", { outcome: "carried", settledAt: Date.now() }),
		],
	};
	const complete = buildMotionArgumentCompletions(
		[{ name: "aye", description: "" }],
		{},
		() => ({ state, pid: 200 }) as unknown as CoordLink,
	);
	const as = (pid: number) =>
		buildMotionArgumentCompletions(
			[{ name: "aye", description: "" }],
			{},
			() => ({ state, pid }) as unknown as CoordLink,
		);

	it("puts the id typed in full ahead of the longer ids it starts", () => {
		expect(complete("aye #2")?.map(item => item.label)).toEqual(["#2", "#20"]);
		expect(complete("aye #20")?.map(item => item.label)).toEqual(["#20"]);
	});

	it("offers each verb only the motions it can act on", () => {
		expect(complete("aye ")?.map(item => item.label)).toEqual(["#2", "#20"]);
		expect(complete("withdraw ")?.map(item => item.label)).toEqual(["#3"]);
		expect(as(100)("withdraw ")?.map(item => item.label)).toEqual(["#2", "#20"]);
		expect(complete("force ")?.map(item => item.label)).toEqual(["#2", "#20", "#3"]);
		expect(complete("hide ")?.map(item => item.label)).toEqual(["#2", "#20", "#3", "#4"]);
		expect(complete("show ")).toBeNull();
	});

	it("leaves a reason, or anything after the id, to be typed freely", () => {
		expect(complete("hold 5 minutes left")).toBeNull();
		expect(complete("hold #2 5 minutes left")).toBeNull();
		expect(complete("aye #9")).toBeNull();
	});

	it("shows the motion's text on one bounded line", () => {
		const long: CoordState = { ...state, motions: [motion("7", { text: `a\n${"b".repeat(300)}`, voters: [200] })] };
		const row = buildMotionArgumentCompletions(
			[],
			{},
			() => ({ state: long, pid: 200 }) as unknown as CoordLink,
		)("nay ")![0]!;
		expect(row.description).not.toContain("\n");
		expect(Bun.stringWidth(row.description!)).toBeLessThanOrEqual(80);
	});
});
