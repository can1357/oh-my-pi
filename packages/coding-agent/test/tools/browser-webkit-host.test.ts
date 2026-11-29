import { afterEach, describe, expect, it, vi } from "bun:test";
import { TernError } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/wire";
import { WebKitHost, WebKitUnavailableError } from "@oh-my-pi/pi-coding-agent/tools/browser/webkit/host";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { createFakeHost, type FakeHost, isProcessAlive } from "./webkit-fake-host";

let fake: FakeHost | undefined;
let host: WebKitHost | undefined;

afterEach(async () => {
	await host?.close();
	host = undefined;
	await fake?.remove();
	fake = undefined;
});

async function launch(mode?: Parameters<typeof createFakeHost>[0]) {
	fake = await createFakeHost(mode);
	host = await WebKitHost.launch(fake.executable);
	return { fake, host };
}

describe("WebKitHost", () => {
	it("greets a child process over its standard streams and correlates its answers by id", async () => {
		const { fake, host } = await launch();
		// The welcome's ops arrived through stdout: native DOM reads are on for this host.
		expect(host.client.supports("dom")).toBe(true);

		const [first, second, missing] = await Promise.all([
			host.client.request({ op: "echo", value: "one" }),
			host.client.request({ op: "echo", value: { nested: [2] } }),
			host.client.request({ op: "missing", block: 9 }).catch((error: unknown) => error),
		]);
		expect(first).toEqual({ echo: "one" });
		expect(second).toEqual({ echo: { nested: [2] } });
		expect(missing).toBeInstanceOf(TernError);
		expect((missing as TernError).kind).toBe("not_found");
		expect(await fake.requests()).toEqual([
			{ op: "echo", value: "one" },
			{ op: "echo", value: { nested: [2] } },
			{ op: "missing", block: 9 },
		]);

		// Closing ends the host's input, which is how it is told to exit.
		const pid = await fake.pid();
		await host.close();
		expect(await fake.sawEndOfInput()).toBe(true);
		expect(isProcessAlive(pid)).toBe(false);
	});

	it("fails pending and later requests as a dropped connection when the child exits", async () => {
		const { host } = await launch();
		const pending = host.client.request({ op: "hang" }).catch((error: unknown) => error);
		const dying = host.client.request({ op: "die" }).catch((error: unknown) => error);

		for (const failure of [await pending, await dying]) {
			expect(failure).toBeInstanceOf(TernError);
			expect((failure as TernError).kind).toBe("closed");
			expect((failure as TernError).message).toContain("exited with code 7");
		}
		expect(host.client.connected).toBe(false);
		const later = await host.client.request({ op: "state", block: 1 }).catch((error: unknown) => error);
		expect((later as TernError).kind).toBe("closed");
	});

	it("reports a host that exits before greeting, or cannot be started, as unavailable", async () => {
		fake = await createFakeHost("exit-on-hello");
		const exited = await WebKitHost.launch(fake.executable).catch((error: unknown) => error);
		expect(exited).toBeInstanceOf(WebKitUnavailableError);
		expect((exited as Error).message).toContain("exited with code 3");

		const absent = await WebKitHost.launch(`${fake.dir}/no-such-host`).catch((error: unknown) => error);
		expect(absent).toBeInstanceOf(WebKitUnavailableError);
	});

	it.each([true, false])("handles a slow or absent greeting (answers: %s)", async answers => {
		fake = await createFakeHost("late-welcome");
		vi.useFakeTimers();
		try {
			const launching = WebKitHost.launch(fake.executable);
			if (answers) {
				vi.advanceTimersByTime(11_000);
				await fake.welcome();
				host = await launching;
				expect(host.client.connected).toBe(true);
			} else {
				const failure = launching.catch((error: unknown) => error);
				vi.advanceTimersByTime(60_000);
				expect(await failure).toBeInstanceOf(WebKitUnavailableError);
				expect(((await failure) as Error).message).toContain("did not answer the greeting in time");
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops a host still starting when its open is abandoned", async () => {
		fake = await createFakeHost("late-welcome");
		const controller = new AbortController();
		const launching = WebKitHost.launch(fake.executable, undefined, controller.signal).catch(
			(error: unknown) => error,
		);
		while (!(await fake.pid())) await Bun.sleep(10);
		const pid = await fake.pid();
		controller.abort();
		expect(await launching).toBeInstanceOf(ToolAbortError);
		expect(isProcessAlive(pid)).toBe(false);
	});

	it("kills a host that keeps running after its input closed", async () => {
		const { fake, host } = await launch("ignore-eof");
		const pid = await fake.pid();
		await host.close();
		expect(await fake.sawEndOfInput()).toBe(true);
		expect(isProcessAlive(pid)).toBe(false);
	}, 15_000);
});
