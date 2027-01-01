import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts");

type Frame = Record<string, unknown> & { type: string };

describe("RPC /plan-review", () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/** Runs the fixture over raw frames: `RpcClient` has no way to answer a dialog. */
	async function start(env: Record<string, string> = {}) {
		const temp = TempDir.createSync("omp-rpc-plan-review-");
		cleanups.push(async () => await temp.remove());
		const child = Bun.spawn([process.execPath, FIXTURE], {
			cwd: temp.path(),
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: temp.path(),
				PI_NO_TITLE: "1",
				GOAL_RPC_SCRIPT: "idle",
				GOAL_RPC_PERSIST: "1",
				...env,
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		cleanups.push(async () => {
			child.kill("SIGKILL");
			await child.exited;
		});

		const frames: Frame[] = [];
		const waiters = new Set<() => void>();
		void (async () => {
			let rest = "";
			for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
				const lines = (rest + chunk).split("\n");
				rest = lines.pop() ?? "";
				for (const line of lines) if (line.trim()) frames.push(JSON.parse(line) as Frame);
				for (const check of waiters) check();
			}
		})();
		/** The first frame at or after `from` that `match` accepts. */
		function frame(label: string, match: (frame: Frame) => boolean, from = 0): Promise<Frame> {
			const seen = Promise.withResolvers<Frame>();
			const check = () => {
				const found = frames.slice(from).find(match);
				if (!found) return;
				waiters.delete(check);
				seen.resolve(found);
			};
			waiters.add(check);
			check();
			return withTimeout(seen.promise, 15_000, `Timed out waiting for ${label}`);
		}

		const write = (value: object) => {
			child.stdin.write(`${JSON.stringify(value)}\n`);
			child.stdin.flush();
		};
		let requests = 0;
		async function send(command: Frame): Promise<Record<string, unknown>> {
			const id = `t${++requests}`;
			write({ id, ...command });
			const response = await frame(`the ${command.type} response`, f => f.type === "response" && f.id === id);
			expect(response).toMatchObject({ success: true });
			return (response.data ?? {}) as Record<string, unknown>;
		}
		const prompt = (message: string) => send({ type: "prompt", message });
		const planning = async () => (await send({ type: "get_state" })).planModeEnabled;
		const transcript = async () => JSON.stringify((await send({ type: "get_messages" })).messages);

		await frame("the ready frame", f => f.type === "ready");
		const { sessionFile } = await send({ type: "get_state" });
		const planFile = path.join((sessionFile as string).replace(/\.jsonl$/, ""), "local", "login-plan.md");

		/** Turns plan mode on with a plan on disk and opens its review. */
		async function openReview(): Promise<Frame> {
			await prompt("/plan on");
			await Bun.write(planFile, "# Login plan\n\nfirst draft step");
			await prompt("/plan-review");
			return frame("the review", f => f.type === "extension_ui_request" && f.method === "select");
		}
		const answer = (review: Frame, value: object) =>
			write({ type: "extension_ui_response", id: review.id, ...value });
		const closed = (review: Frame) =>
			frame("the review to close", f => f.type === "extension_ui_request" && f.targetId === review.id);

		return { child, frames, frame, send, prompt, planning, transcript, planFile, openReview, answer, closed };
	}

	test("approving leaves plan mode and carries out the plan as it is on disk", async () => {
		const rpc = await start();
		const review = await rpc.openReview();
		expect(review).toMatchObject({
			approval: true,
			planFilePath: rpc.planFile,
			options: ["Approve and execute", "Refine plan"],
		});
		expect(review.title).toContain("first draft step");
		// The open review holds no other command back, and approves nothing by itself.
		expect(await rpc.planning()).toBe(true);

		await Bun.write(rpc.planFile, "# Login plan\n\nedited step");
		rpc.answer(review, { value: "Approve and execute" });
		await rpc.frame("the end of the turn", f => f.type === "agent_end");
		expect(await rpc.planning()).toBe(false);
		const transcript = await rpc.transcript();
		expect(transcript).toContain("Plan approved.");
		// The plan's text reaches the agent once.
		expect(transcript.split("edited step")).toHaveLength(2);
		expect(transcript).not.toContain("first draft step");
	}, 30_000);

	test("an approved plan whose turn cannot start reaches the agent with the next prompt", async () => {
		const rpc = await start();
		const review = await rpc.openReview();
		await rpc.prompt("/goaltest-drop-key");
		rpc.answer(review, { value: "Approve and execute" });
		await rpc.frame("the failure", f => f.type === "notice" && f.source === "plan" && f.level === "error");
		expect(await rpc.planning()).toBe(false);
		expect(await rpc.transcript()).not.toContain("first draft step");

		await rpc.prompt("/goaltest-restore-key");
		await rpc.prompt("go on");
		await rpc.frame("the end of the turn", f => f.type === "agent_end");
		expect((await rpc.transcript()).split("first draft step")).toHaveLength(2);
	}, 30_000);

	test("a prompt right after the approval does not discard it", async () => {
		const rpc = await start();
		const review = await rpc.openReview();
		rpc.answer(review, { value: "Approve and execute" });
		await rpc.prompt("also do X");
		await rpc.frame(
			"the plan's turn",
			f => f.type === "message_end" && JSON.stringify(f.message).includes("Plan approved."),
		);
		expect(await rpc.planning()).toBe(false);
		const transcript = await rpc.transcript();
		expect(transcript).toContain("also do X");
		expect(transcript.split("first draft step")).toHaveLength(2);
	}, 30_000);

	test("a second review is refused while one is open", async () => {
		const rpc = await start();
		await rpc.openReview();
		const from = rpc.frames.length;
		await rpc.prompt("/plan-review");
		expect((await rpc.frame("the refusal", f => f.type === "command_output", from)).text).toContain("already open");
	}, 30_000);

	test.each([
		["Refine", { value: "Refine plan" }],
		["a dismissal", { cancelled: true }],
		["an unknown answer", { value: "yes" }],
	])(
		"%s keeps plan mode on without a turn, and the review can be opened again",
		async (_case, value) => {
			const rpc = await start();
			rpc.answer(await rpc.openReview(), value);
			expect(await rpc.planning()).toBe(true);

			const from = rpc.frames.length;
			await rpc.prompt("/plan-review");
			await rpc.frame("the second review", f => f.type === "extension_ui_request" && f.method === "select", from);
			expect(rpc.frames.some(f => f.type === "agent_start")).toBe(false);
		},
		30_000,
	);

	test("a new turn closes the review, and a late approve approves nothing", async () => {
		const rpc = await start();
		const review = await rpc.openReview();
		await rpc.prompt("Use sessions instead.");
		await rpc.closed(review);
		rpc.answer(review, { value: "Approve and execute" });
		await rpc.frame("the end of the turn", f => f.type === "agent_end");
		expect(await rpc.planning()).toBe(true);
		expect(await rpc.transcript()).not.toContain("Plan approved.");
	}, 30_000);

	test.each([
		["abort", { type: "abort" }, true],
		["/plan off", { type: "prompt", message: "/plan off" }, false],
		["a new session", { type: "new_session" }, false],
	])(
		"%s closes the review without approving",
		async (_case, command, planning) => {
			const rpc = await start();
			const review = await rpc.openReview();
			await rpc.send(command);
			await rpc.closed(review);
			rpc.answer(review, { value: "Approve and execute" });
			expect(await rpc.planning()).toBe(planning);
			expect(rpc.frames.some(f => f.type === "agent_start")).toBe(false);
		},
		30_000,
	);

	test("says why there is nothing to review", async () => {
		const rpc = await start({ GOAL_RPC_SCRIPT: "slow-idle" });
		const refusal = async (text: string) => {
			const from = rpc.frames.length;
			await rpc.prompt("/plan-review");
			expect((await rpc.frame("the refusal", f => f.type === "command_output", from)).text).toContain(text);
		};
		await refusal("Plan mode is not active.");
		await rpc.prompt("/plan on");
		await refusal("No plan to review yet.");

		await Bun.write(rpc.planFile, "# Login plan");
		await rpc.prompt("plan the login");
		await rpc.prompt("/goaltest-await-stall");
		await refusal("The agent is working.");
		expect(rpc.frames.some(f => f.type === "extension_ui_request" && f.method === "select")).toBe(false);
	}, 30_000);

	test("is not offered to a host that shows no dialogs", async () => {
		const rpc = await start({ GOAL_RPC_HEADLESS: "1" });
		const { commands } = await rpc.send({ type: "get_available_commands" });
		expect((commands as { name: string }[]).map(command => command.name)).not.toContain("plan-review");
		await rpc.prompt("/plan-review");
		expect((await rpc.frame("the refusal", f => f.type === "command_output")).text).toContain("not available");
	}, 30_000);

	test("omp exits when an extension shuts it down with a review open", async () => {
		const rpc = await start();
		await rpc.openReview();
		await rpc.prompt("/goaltest-shutdown");
		expect(await withTimeout(rpc.child.exited, 10_000, "omp stayed alive")).toBe(0);
	}, 30_000);

	test("omp exits when the client disconnects with a review open", async () => {
		const rpc = await start();
		await rpc.openReview();
		rpc.child.stdin.end();
		expect(await withTimeout(rpc.child.exited, 15_000, "omp stayed alive after the disconnect")).toBe(0);
	}, 30_000);
});
