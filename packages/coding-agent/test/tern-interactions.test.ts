/** Drive an installed Tern by screen coordinates; no user panes, credentials, or model requests. */
import { expect, test } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { type } from "@oh-my-pi/omptype";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { $which, getAgentDbPath, isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import { quotePosixArgv } from "../src/utils/shell-quote";

const element = type({ "text?": "string", "title?": "string", rect: ["number", "number", "number", "number"] });
const reply = type({
	ok: "boolean",
	"error?": "string",
	"nodes?": element.array(),
	"png?": "string",
	"layout?": "string",
});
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

interface TernLaunchFixture {
	readonly cliArgs?: readonly string[];
	readonly bunArgs?: readonly string[];
}

interface TernLaunchOptions {
	/** Put the resumed transcript where the local stats sync discovers it too. */
	readonly statsSession?: boolean;
	/** Prepare isolated fixtures and return additional Bun and CLI arguments. */
	readonly setup?: (paths: { dir: string; agent: string; home: string }) => Promise<TernLaunchFixture>;
}

async function withTern(
	run: (harness: TernHarness) => Promise<void>,
	session?: (cwd: string) => readonly unknown[],
	options: TernLaunchOptions = {},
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
	const sessionPath = options.statsSession
		? path.join(agent, "sessions", "fixture", "usage.jsonl")
		: dir.join("fixture.jsonl");
	const entries = session?.(dir.path());
	if (entries) await Bun.write(sessionPath, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
	const fixture = (await options.setup?.({ dir: dir.path(), agent, home })) ?? {};
	const extraArgs = fixture.cliArgs ?? [];
	const bunArgs = fixture.bunArgs ?? [];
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
		const started = performance.now();
		const deadline = started + 30_000;
		// An external process creates the socket, so deterministic timers cannot drive its startup.
		for (;;) {
			try {
				await fs.access(socket);
				break;
			} catch (error) {
				if (!isEnoent(error)) throw error;
				if (performance.now() >= deadline || server.exitCode !== null) {
					const stderr = (await log.exists()) ? (await log.text()).trim().slice(-4000) : "";
					const elapsed = Math.round(performance.now() - started);
					const status = server.exitCode === null ? "still running" : `exited with code ${server.exitCode}`;
					throw new Error(
						`Tern control socket was not ready after ${elapsed}ms (30s limit; server ${status}).${stderr ? `\nTern stderr:\n${stderr}` : "\nTern stderr was empty."}`,
						{ cause: error },
					);
				}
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
				...bunArgs,
				path.resolve(import.meta.dir, "../src/cli.ts"),
				...extraArgs,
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
		if (Bun.env.OMP_TERN_DEBUG) {
			if (client) {
				try {
					const live = await ctl("tree");
					console.error("Live Tern tree:", JSON.stringify(live.nodes?.slice(0, 200) ?? []));
				} catch (diagnosticError) {
					console.error("Live Tern tree unavailable:", diagnosticError);
				}
			}
			try {
				const auth = await AuthStorage.create(getAgentDbPath(agent));
				try {
					console.error(
						"Stored auth rows:",
						auth.credentials.snapshot().credentials.map(({ provider, credential }) => ({
							provider,
							type: credential.type,
							source: credential.type === "api_key" ? credential.source : undefined,
						})),
					);
				} finally {
					auth.close();
				}
			} catch (diagnosticError) {
				console.error("Stored auth unavailable:", diagnosticError);
			}
			console.error("Fixture files:", await fs.readdir(dir.path(), { recursive: true }));
		}
		if (await log.exists()) {
			const stderr = (await log.text()).trim().slice(-4000);
			if (stderr && !String(error).includes(stderr)) console.error(stderr);
		}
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

const USAGE_FETCH_FIXTURE = `globalThis.fetch = async (input, init) => {
		const url = String(input);
		const now = Date.now();
		const monthReset = new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString();
		const weekReset = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
		if (url === "https://api.mistral.ai/v1/billing/subscription" || url === "https://api.mistral.ai/v1/billing/budget") {
			const headers = new Headers(init?.headers);
			if (init?.method !== "GET" || init.redirect !== "error" || headers.get("authorization") !== "Bearer synthetic-login-key") {
				throw new Error("Unexpected billing request in the offline Tern fixture");
			}
			if (url.endsWith("/subscription")) {
				return Response.json({ plan_name: "INDIVIDUAL", vibe_payg_enabled: null });
			}
			return Response.json({ vibe_budget: {
				usage_percentage: 50,
				included: true,
				initial_budget: 300,
				reset_at: monthReset,
				payg_enabled: false,
				windows: [
					{ name: "month", usage_percentage: 50, resets_at: monthReset },
					{ name: "week", usage_percentage: 25, resets_at: weekReset },
				],
			}, api_budget: { usage_percentage: 99, initial_budget: 50 } });
		}
		if (url.startsWith("https://api.mistral.ai/v1/models")) return Response.json({ data: [] });
		throw new Error("Unexpected network request in the offline Tern fixture: " + url);
	};
`;

function usageSession(cwd: string): readonly unknown[] {
	const now = Date.now();
	const old = now - 10 * 24 * 60 * 60_000;
	const user = (id: string, parentId: string | null, at: number) => ({
		type: "message",
		id,
		parentId,
		timestamp: new Date(at).toISOString(),
		message: { role: "user", content: [{ type: "text", text: "synthetic" }], timestamp: at },
	});
	const assistant = (id: string, parentId: string, at: number, input: number) => ({
		type: "message",
		id,
		parentId,
		timestamp: new Date(at).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "synthetic" }],
			api: "openai-completions",
			provider: "mistral",
			model: "mistral-large-test",
			stopReason: "stop",
			timestamp: at,
			usage: {
				input,
				output: 40,
				cacheRead: 10,
				cacheWrite: 0,
				totalTokens: input + 50,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	});
	return [
		{
			type: "session",
			version: 3,
			id: crypto.randomUUID(),
			timestamp: new Date(now).toISOString(),
			cwd,
		},
		user("user-old", null, old),
		assistant("assistant-old", "user-old", old, 450),
		user("user-recent", "assistant-old", now),
		assistant("assistant-recent", "user-recent", now, 250),
	];
}

test.skipIf(!available && Bun.env.OMP_REQUIRE_TERN !== "1")(
	"real Tern /usage renders synthetic Vibe quotas and local observed model consumption",
	async () => {
		await withTern(
			async ({ ctl, visible, click, enterText }) => {
				const capture = async (name: string): Promise<void> => {
					const out = Bun.env.OMP_TERN_USAGE_SHOTS;
					if (!out) return;
					const shot = await ctl("shot", name);
					if (!shot.png || !shot.layout) throw new Error(`Tern shot ${name} returned no paths`);
					await fs.mkdir(out, { recursive: true });
					await Promise.all([
						fs.copyFile(shot.png, path.join(out, `${name}.png`)),
						fs.copyFile(shot.layout, path.join(out, `${name}.layout.json`)),
					]);
				};
				await enterText("/usage");
				await ctl("key", "Enter");
				for (const label of ["Vibe Code monthly allowance", "Vibe Code weekly allowance"]) {
					await visible('[data-role="omp.usage.label"]', node => node.text?.includes(label) === true, label);
				}
				const resets = await ctl("tree", '[data-role="omp.usage.reset"]');
				expect(resets.nodes?.filter(node => node.text?.includes("resets in"))).toHaveLength(2);
				await visible(
					'[data-role="omp.usage.provider.meta"]',
					node => node.text === "Pro",
					"Vibe subscription plan",
				);
				const observed = '[data-role="omp.usage.observed-model-table"]';
				expect((await ctl("tree", observed)).nodes ?? []).toHaveLength(0);
				await click(
					await visible('[data-role="omp.btn"]', node => node.text?.includes("Refresh") === true, "Refresh"),
				);
				await visible(
					'[data-role="omp.usage.head"]',
					node => !node.text?.includes("Refreshing"),
					"completed usage refresh",
				);
				await capture("usage-overview");

				// Use the panel's Details key binding; sheet motion can move pointer targets between frames.
				await ctl("key", "d");
				await visible(".sf-tab.on", node => node.text === "Details", "active Usage Details tab");
				await visible(
					'[data-role="omp.usage.facts"]',
					node => node.text?.includes("Pro") === true,
					"subscription plan in Usage Details",
				);
				await ctl("move", "600", "400");
				await ctl("wheel", "0", "2000");
				await visible(
					observed,
					node => node.text?.includes("mistral-large-test") === true && node.text.includes("800") === true,
					"local 30-day model consumption in Usage Details",
					[1200, 800],
				);
				await capture("usage-details");
				await ctl("size", "640", "800", "2");
				await ctl("move", "320", "400");
				await ctl("wheel", "0", "2000");
				await visible(
					observed,
					node =>
						node.text?.includes("mistral-large-test") === true &&
						node.text.includes("Requests") === true &&
						node.text.includes("Tokens") === true &&
						node.text.includes("800") === true,
					"readable model, request, and token columns at narrow width",
					[640, 800],
				);
				await capture("usage-details-narrow");
				await click(await visible('[data-role="omp.btn"]', node => node.text?.includes("Close") === true, "Close"));
				await waitForClose(ctl, '[data-role="omp.overlay.usage"]', 2_000);
			},
			usageSession,
			{
				statsSession: true,
				setup: async ({ dir, agent }) => {
					const extension = path.join(dir, "usage-extension.ts");
					await Bun.write(extension, USAGE_FETCH_FIXTURE);
					const auth = await AuthStorage.create(getAgentDbPath(agent));
					try {
						await auth.credentials.set("mistral", {
							type: "api_key",
							key: "synthetic-login-key",
							source: "login",
						});
					} finally {
						auth.close();
					}
					return { bunArgs: ["--preload", extension] };
				},
			},
		);
	},
	100_000,
);
