/** Drive an installed Tern by screen coordinates; no user panes, credentials, or model requests. */
import { expect, test } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { type } from "@oh-my-pi/omptype";
import { $which, isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import { quotePosixArgv } from "../src/utils/shell-quote";

const element = type({ "text?": "string", "title?": "string", rect: ["number", "number", "number", "number"] });
const reply = type({ ok: "boolean", "error?": "string", "nodes?": element.array() });
type Element = typeof element.infer;

const tern = $which("tern");
const available = Boolean(tern) && process.platform !== "win32";
const ANNOTATION_SOURCE = ['const greeting = "hello";', "const answer = 42;", "console.log(greeting);", ""].join("\n");
type ControlReply = typeof reply.infer;
type TernHarness = {
	ctl: (...args: string[]) => Promise<ControlReply>;
	visible(
		selector: string,
		match: (node: Element) => boolean,
		description: string,
		viewport?: readonly [number, number],
	): Promise<Element>;
	click(node: Element): Promise<ControlReply>;
	enterText(text: string): Promise<ControlReply>;
};

const picker = ".sf-layer > .sf-picker";
const reviewList = '.sf-list[data-role="omp.review.text"]';

async function waitForClose(ctl: TernHarness["ctl"], selector: string, timeout: number): Promise<void> {
	const deadline = performance.now() + timeout;
	while ((await ctl("tree", selector)).nodes?.length) {
		if (performance.now() >= deadline) throw new Error(`${selector} did not close`);
		// The installed Tern process publishes DOM frames on the real clock.
		await Bun.sleep(25);
	}
}

async function withTern(
	run: (harness: TernHarness) => Promise<void>,
	session?: (cwd: string) => readonly unknown[],
	config?: string,
): Promise<void> {
	if (!tern || !available) throw new Error("test:tern requires Tern with `serve` and `ctl` on PATH and a POSIX shell");
	await using dir = await TempDir.create("omp-tern-");
	const socket = dir.join("control.sock");
	const home = dir.join("home");
	const agent = dir.join("agent");
	const env = {
		PATH: Bun.env.PATH,
		LANG: "en_US.UTF-8",
		SHELL: "/bin/sh",
		HOME: home,
		TERN_CONFIG_DIR: dir.join("tern"),
	};
	await fs.mkdir(home);
	await Bun.write(dir.join("sample-note.txt"), "Local completion target\n");
	await Bun.write(dir.join("sample-source.ts"), ANNOTATION_SOURCE);
	await Bun.write(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				smoke: {
					baseUrl: "http://127.0.0.1:1/v1",
					apiKey: "unused",
					api: "openai-completions",
					models: ["alpha", "beta"].map(id => ({
						id,
						name: `Smoke ${id}`,
						reasoning: true,
						input: ["text"],
						contextWindow: 32768,
						maxTokens: 4096,
					})),
				},
			},
		}),
	);
	if (config) await Bun.write(path.join(agent, "config.yml"), config);
	const sessionPath = dir.join("fixture.jsonl");
	const entries = session?.(dir.path());
	if (entries) await Bun.write(sessionPath, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
	const log = Bun.file(dir.join("server.log"));
	const server = Bun.spawn([tern, "serve", "--control", socket, "--out", dir.path()], {
		cwd: dir.path(),
		env,
		stdin: "ignore",
		stdout: "ignore",
		stderr: log,
		timeout: 90_000,
	});

	// Tern's control socket exchanges newline-delimited commands and JSON replies. Keep one
	// connection open so polling the UI tree does not spawn a new `tern ctl` process each time.
	let client: Socket | undefined;
	let replies: AsyncIterator<string>;
	async function ctl(...args: string[]): Promise<ControlReply> {
		if (!client) throw new Error("Tern control connection is not open");
		client.write(`${args.join(" ")}\n`);
		const response = await replies.next();
		if (response.done) throw new Error(`Tern control connection closed during ${args[0]}`);
		const data = reply.assert(JSON.parse(response.value));
		if (!data.ok) throw new Error(`${args[0]}: ${data.error}`);
		return data;
	}
	async function visible(
		selector: string,
		match: (node: Element) => boolean,
		description: string,
		viewport?: readonly [number, number],
	): Promise<Element> {
		const deadline = performance.now() + 10_000;
		let nodes: Element[] = [];
		do {
			nodes = (await ctl("tree", selector)).nodes ?? [];
			const found = nodes.find(node => {
				if (!match(node)) return false;
				if (!viewport) return true;
				const [x, y, w, h] = node.rect;
				return w > 0 && h > 0 && x >= 0 && y >= 0 && x + w <= viewport[0] && y + h <= viewport[1];
			});
			if (found) return found;
			await Bun.sleep(25);
		} while (performance.now() < deadline && server.exitCode === null);
		throw new Error(`Expected ${description}; visible ${selector}: ${JSON.stringify(nodes).slice(0, 1000)}`);
	}
	const click = ({ rect: [x, y, w, h] }: Element) => ctl("click", String(x + w / 2), String(y + h / 2));
	const enterText = (text: string) => ctl("type", JSON.stringify(text));

	try {
		const deadline = performance.now() + 10_000;
		for (;;) {
			try {
				await fs.access(socket);
				break;
			} catch (error) {
				if (!isEnoent(error) || performance.now() >= deadline || server.exitCode !== null) throw error;
				await Bun.sleep(25);
			}
		}
		client = createConnection(socket);
		await once(client, "connect");
		replies = createInterface({ input: client })[Symbol.asyncIterator]();
		await ctl("size", "1200", "800", "2");
		await ctl("reduce-motion", "on");
		await ctl("ready");
		// The temporary cwd and HOME isolate discovery. --no-extensions also hides bundled /annotate.
		await enterText(
			`${quotePosixArgv(["cd", dir.path()])} && exec ${quotePosixArgv([
				"env",
				"-i",
				`PATH=${env.PATH}`,
				`HOME=${home}`,
				`LANG=${env.LANG}`,
				`PI_CODING_AGENT_DIR=${agent}`,
				"TERM=xterm-256color",
				"TERM_PROGRAM=tern",
				"OMP_SKIP_SETUP=1",
				// Test runtime: keeps omp off the OS keychain.
				"PI_TEST_RUNTIME=1",
				process.execPath,
				path.resolve(import.meta.dir, "../src/cli.ts"),
				"--no-skills",
				"--no-rules",
				"--no-lsp",
				...(entries ? ["--session", sessionPath] : ["--no-session"]),
				"--model",
				"smoke/alpha",
				"--thinking",
				"high",
			])}`,
		);
		await ctl("key", "Enter");
		await visible(".sf-row.sf-act", node => node.text === "Smoke alpha", "launched session");
		await run({ ctl, visible, click, enterText });
	} catch (error) {
		if (await log.exists()) console.error((await log.text()).slice(-1600));
		throw error;
	} finally {
		if (server.exitCode === null) {
			if (client) await ctl("quit").catch(() => server.kill());
			else server.kill();
		}
		client?.destroy();
		await server.exited;
	}
}

test.skipIf(!available && Bun.env.OMP_REQUIRE_TERN !== "1")(
	"clicking a provider in Tern edits its request limit and Clear all removes every limit",
	async () => {
		await withTern(
			async ({ ctl, visible, click, enterText }) => {
				const viewport = [1200, 800] as const;
				const editor = ".pf-editor";
				const openLimits = async () => {
					await click(await visible(".pf-row .btn", node => node.text === "Edit…", "Edit limits", viewport));
				};
				const rows = `${editor} .sf-item`;
				const provider = (name: string, detail: string) =>
					visible(
						rows,
						node => node.text?.toLowerCase().startsWith(name) === true && node.text.endsWith(detail),
						`${name} with ${detail}`,
						viewport,
					);

				await enterText("/settings");
				await ctl("key", "Enter");
				await click(await visible(".pf-search", () => true, "settings search", viewport));
				await enterText("flight");
				await openLimits();
				await click(await provider("openai", "Limit: 8"));
				await visible(
					`${editor} .sf-text`,
					node => node.text === "Max In-Flight Requests: OpenAI",
					"OpenAI's request limit editor",
					viewport,
				);
				await ctl("key", "Backspace");
				await ctl("key", "3");
				await ctl("key", "Enter");
				await waitForClose(ctl, `${editor}.on`, 10_000);
				await openLimits();
				await provider("openai", "Limit: 3");
				await provider("smoke", "Limit: 4");

				const clearAll = (node: Element) => node.text?.startsWith("Clear all limits") === true;
				await click(await visible(rows, clearAll, "Clear all limits", viewport));
				await waitForClose(ctl, `${editor}.on`, 10_000);
				await openLimits();
				// Only the available fixture provider remains in the picker without a configured limit.
				await provider("smoke", "Unlimited");
				expect((await ctl("tree", rows)).nodes?.some(clearAll)).toBe(false);
			},
			undefined,
			"providers:\n  maxInFlightRequests:\n    openai: 8\n    smoke: 4\n",
		);
	},
	40_000,
);

test.skipIf(!available && Bun.env.OMP_REQUIRE_TERN !== "1")(
	"real Tern pointer controls preserve the draft and annotate a highlighted source line",
	async () => {
		await withTern(async ({ ctl, visible, click, enterText }) => {
			const draft = (text: string) =>
				visible(".sf-editor", node => node.text === text, `composer draft ${JSON.stringify(text)}`);
			const replaceDraftLine = async (text: string) => {
				// Clear the line through the composer: Tern's `type` can mix raw keys
				// with native edits when replacing a Tern-owned selection.
				await ctl("key", "Ctrl+u");
				await visible(".sf-editor.empty", () => true, "cleared composer draft");
				await enterText(text);
				await draft(text);
			};
			const chip = (name: string) =>
				visible(".sf-row.sf-act", node => node.text === `Smoke ${name}`, `model chip Smoke ${name}`);

			await enterText("discard me");
			await draft("discard me");
			await replaceDraftLine("keep @sample-no");
			await click(
				await visible(".pk-row", node => node.text?.includes("sample-note.txt") === true, "file suggestion"),
			);
			const kept = "keep @sample-note.txt";
			await draft(kept);

			// The nested ring is a different target from the model name, despite sharing its chip.
			const effort = await visible(".sf-effort.sf-act", node => Boolean(node.title), "interactive effort ring");
			await click(effort);
			await visible(
				".sf-effort.sf-act",
				node => Boolean(node.title) && node.title !== effort.title,
				"changed effort level",
			);
			await click(await chip("alpha"));
			await visible(picker, node => node.rect[2] > 0 && node.rect[3] > 0, "visible session model picker");
			await enterText("smoke/beta");
			// Beta is visible in the unfiltered list too, at a different coordinate. Wait until
			// the new query is displayed and the filtered row is selected before clicking it.
			await visible(".pk-search", node => node.text === "smoke/beta", "rendered model search");
			await click(
				await visible(".pk-row.sel", node => node.text?.includes("beta") === true, "selected beta result"),
			);
			await chip("beta");
			await draft(kept);
			await waitForClose(ctl, picker, 10_000);
			await replaceDraftLine("/annotate sample-source.ts");
			await ctl("key", "Enter");

			await visible(`${reviewList} .sf-t-info`, node => node.text === "const", "highlighted TypeScript keyword");
			await ctl("size", "850", "700", "2");
			const isSecondLine = (node: Element) => node.text?.includes("const answer = 42;") === true;
			await click(await visible(`${reviewList} .sf-item`, isSecondLine, "visible source line 2"));
			await visible(`${reviewList} .sf-item[aria-selected="true"]`, isSecondLine, "selected source line 2");
			await ctl("key", "a");
			await visible(".sf-text", node => node.text === "Note on line 2", "note editor for the selected line");
			const annotationNote = "Check this exact value.";
			await enterText(annotationNote);
			await ctl("key", "Enter");
			await visible(`${reviewList} .sf-item`, node => node.text?.includes(annotationNote) === true, "saved note");
			await click(
				await visible(
					'[data-role="omp.actions"] [data-role="omp.btn"]',
					node => node.text === "Paste into prompt",
					"paste annotations action",
				),
			);
			// A file note references the file by path:line instead of embedding it (#22158).
			await visible(
				".sf-editor",
				node => node.text?.includes(`sample-source.ts:2 — ${annotationNote}`) === true,
				"path:line annotation feedback pasted into the composer",
			);
		});
	},
	100_000,
);

function annotationSession(cwd: string): readonly unknown[] {
	const timestamp = new Date().toISOString();
	const userMessage = (id: string, parentId: string | null, text: string) => ({
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
	});
	return [
		{ type: "session", version: 3, id: crypto.randomUUID(), timestamp, cwd },
		userMessage(
			"11111111",
			null,
			[
				"sessionWholeTurnOnly",
				"",
				...['const sessionBlockOne = "first";', 'const sessionBlockTwo = "second";'].map(
					code => `\`\`\`ts\n${code}\n\`\`\`\n`,
				),
			].join("\n"),
		),
		userMessage("22222222", "11111111", "newerTurnWithoutBlocks"),
	];
}

test.skipIf(!available && Bun.env.OMP_REQUIRE_TERN !== "1")(
	"`/copy` and `/annotate session` preserve block previews and exact selection on desktop and phone",
	async () => {
		for (const command of ["/copy", "/annotate session"] as const) {
			await withTern(async ({ ctl, visible, click, enterText }) => {
				for (const mode of ["desktop", "phone"] as const) {
					const viewport = mode === "phone" ? ([390, 844] as const) : ([1200, 800] as const);
					async function pressVisible(selector: string, match: (node: Element) => boolean, description: string) {
						const node = await visible(selector, match, description, viewport);
						if (mode === "desktop") {
							await click(node);
							return;
						}
						const [x, y, w, h] = node.rect;
						const coords = [String(x + w / 2), String(y + h / 2)];
						await ctl("touch", "down", "1", ...coords);
						await ctl("touch", "up", "1", ...coords);
					}

					if (mode === "phone") {
						await ctl("size", String(viewport[0]), String(viewport[1]), "2");
						await ctl("phone", "on");
					}
					const context = `${mode} ${command}`;
					if (mode === "phone")
						await pressVisible(".sf-deco.sf-caption", () => true, `${context}: tap the phone composer`);
					await enterText(command);
					if (mode === "phone")
						await visible(".sf-editor", node => node.text === command, `${context}: composer draft`, viewport);
					// The phone layout does not expose a touch Send button here. Submit via the
					// hardware keyboard; the picker interactions below still use real touch.
					await ctl("key", "Enter");
					await visible(
						".sf-picker .pk-row.sel",
						node => node.text?.includes("newerTurnWithoutBlocks") === true,
						`${context}: latest turn initially selected`,
						viewport,
					);
					const isEarlierTurn = (node: Element) => node.text?.includes("sessionWholeTurnOnly") === true;
					await pressVisible(".sf-picker .pk-row", isEarlierTurn, `${context}: earlier turn with two blocks`);
					await visible(".sf-picker .pk-row.sel", isEarlierTurn, `${context}: earlier turn highlighted`, viewport);
					await pressVisible('.sf-picker .pk-btn[title^="Blocks"]', () => true, `${context}: Blocks action`);

					const preview = '.sf-section[data-role="omp.picker.block.focused"]';
					if (mode === "desktop")
						await visible(
							preview,
							node => node.text?.includes("sessionBlockOne") === true,
							`${context}: full first-block preview beside the list`,
							viewport,
						);
					// The timeline label also contains this snippet; match a descended block row.
					const isSecondBlock = (node: Element) =>
						node.text?.startsWith("ts ·") === true && node.text.includes("sessionBlockTwo");
					if (command === "/copy") {
						// Browse without changing the system clipboard.
						await visible(".sf-picker .pk-row", isSecondBlock, `${context}: second block row`, viewport);
						// Tern moves the Escape-bound action to the phone header as Done.
						const back = mode === "phone" ? ".sf-picker .pk-esc" : '.sf-picker .pk-btn[title^="Back"]';
						await pressVisible(back, () => true, `${context}: Back action`);
						await visible(
							".sf-picker .pk-row.sel",
							isEarlierTurn,
							`${context}: Back restores the turn`,
							viewport,
						);
						if (mode === "phone") continue;
						await pressVisible('.sf-picker .pk-btn[title^="Close"]', () => true, `${context}: Close action`);
						await waitForClose(ctl, picker, 2_000);
						continue;
					}
					await pressVisible(".sf-picker .pk-row", isSecondBlock, `${context}: second block row`);
					if (mode === "desktop")
						await pressVisible(
							preview,
							node => node.text?.includes("sessionBlockTwo") === true,
							`${context}: click the second-block side preview`,
						);
					const source = await visible(
						reviewList,
						node => node.text?.includes("sessionBlockTwo") === true,
						`${context}: annotation contains the second snippet`,
						viewport,
					);
					expect(source.text).not.toContain("sessionWholeTurnOnly");
					expect(source.text).not.toContain("sessionBlockOne");
					if (mode === "desktop") {
						await ctl("key", "Escape");
						await waitForClose(ctl, reviewList, 2_000);
					}
				}
			}, annotationSession);
		}
	},
	100_000,
);
