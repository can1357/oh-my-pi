/** `/mutex` argument completion, through the real composer: Enter on a fully typed name must submit the command at once. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRoot, effect, type UiNode } from "@oh-my-pi/pi-tui";
import { CoordLink, setCoordLinkForTests } from "../../src/coord/link";
import { PromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import { BUILTIN_SLASH_COMMANDS } from "../../src/slash-commands/builtin-registry";
import { Composer } from "../../src/ui/composer";
import { LocalCoordRoom } from "../fixtures/coord-room";
import { delivered } from "../fixtures/local-module-daemon";
import { typeKeys as type } from "../helpers/tcodingagen30-composer";

let room: LocalCoordRoom;
const links: CoordLink[] = [];

async function session(pid: number, title: string): Promise<CoordLink> {
	const link = new CoordLink({ connect: async () => room.as(pid), pid, replyMs: 200 });
	links.push(link);
	link.announce({ title });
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
	const commands = BUILTIN_SLASH_COMMANDS.filter(command => command.name === "mutex");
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
	for (const link of links.splice(0)) link.stop();
});

describe("/mutex arguments in the composer", () => {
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
