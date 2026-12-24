/**
 * The daemon `speech` module against a real isolated daemon and a fake frame
 * worker (`test/fixtures/fake-frame-worker.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import * as daemonClientModule from "../../src/daemon/client";
import { daemonClient } from "../../src/daemon/client";
import { encodeFrame, FrameDecoder, type SpeechFrame } from "../../src/daemon/modules/speech-frames";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { SttClient } from "../../src/stt/asr-client";
import * as workerClient from "../../src/subprocess/worker-client";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { beginSettingsTest, restoreSettingsTestState } from "../helpers/settings-test-state";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
const WORKER = path.join(FIXTURES, "fake-frame-worker.ts");
const MODEL = "nemotron-streaming-en-0.6b";

/** Client end of one speech tunnel: frames out, every decoded frame recorded in arrival order. */
class SpeechTunnel {
	readonly frames: SpeechFrame[] = [];
	readonly #tunnel: DaemonTunnel;

	constructor(tunnel: DaemonTunnel) {
		this.#tunnel = tunnel;
		const decoder = new FrameDecoder();
		tunnel.start(
			chunk => decoder.push(chunk, frame => this.frames.push(frame)),
			() => {},
		);
	}

	send(header: Record<string, unknown>, payload?: Uint8Array): void {
		this.#tunnel.send(encodeFrame(header, payload));
	}

	frame(type: string, id: string): Promise<SpeechFrame> {
		return waitFor(
			() => this.frames.find(frame => frame.header.type === type && frame.header.id === id),
			`${type} ${id}`,
		);
	}

	/** Send `stream_start` for `id` and wait for the worker to acknowledge it. */
	async startStream(id: string, tag: string): Promise<void> {
		this.send({ type: "stream_start", id, tag });
		await this.frame("stream_started", id);
	}

	close(): void {
		this.#tunnel.close();
	}
}

describe("daemon speech module", () => {
	let daemon: IsolatedDaemon;
	let tempDir: string;
	let logPath: string;
	const tunnels: SpeechTunnel[] = [];

	beforeEach(async () => {
		daemon = await IsolatedDaemon.create();
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-speech-module-"));
		logPath = path.join(tempDir, "frames.jsonl");
	});

	afterEach(async () => {
		for (const tunnel of tunnels.splice(0)) tunnel.close();
		await daemon.dispose();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	/** Start the isolated daemon, open the speech unit `key`, and return a way to attach tunnels to it. */
	async function openSpeech(key: string): Promise<() => Promise<SpeechTunnel>> {
		const client = await daemonClient();
		daemon.track(client.welcome.daemon.pid);
		const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? tempDir, FAKE_FRAME_LOG: logPath };
		const { unit } = await client.open({
			kind: "speech",
			scope: GLOBAL_SCOPE,
			key,
			params: { command: [process.execPath, WORKER], cwd: FIXTURES, env },
		});
		daemon.track(...unit.pids);
		return async () => {
			const tunnel = new SpeechTunnel(await client.attach(unit.id));
			tunnels.push(tunnel);
			return tunnel;
		};
	}

	/** Headers the worker logged, in order. */
	async function workerLog(): Promise<Record<string, unknown>[]> {
		const text = await fs.readFile(logPath, "utf8").catch(() => "");
		return text
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as Record<string, unknown>);
	}

	function chunks(tunnel: SpeechTunnel): SpeechFrame[] {
		return tunnel.frames.filter(frame => frame.header.type === "stream_chunk");
	}

	it("keeps concurrent streams with the same client id on two tunnels apart", async () => {
		const attach = await openSpeech("stt:auto:auto");
		const a = await attach();
		const b = await attach();
		// Both sessions are open in the worker at once under the same client id.
		await Promise.all([a.startStream("s", "A"), b.startStream("s", "B")]);
		a.send({ type: "stream_push", id: "s", chunks: 3 });
		b.send({ type: "stream_push", id: "s", chunks: 3 });
		await Promise.all([a.frame("stream_done", "s"), b.frame("stream_done", "s")]);

		expect(chunks(a).map(frame => frame.header.tag)).toEqual(["A", "A", "A"]);
		expect(chunks(b).map(frame => frame.header.tag)).toEqual(["B", "B", "B"]);
		const starts = (await workerLog()).filter(header => header.type === "stream_start");
		expect(new Set(starts.map(header => header.id)).size).toBe(2);
	}, 60_000);

	it("delivers a stream's audio chunks only to the originating tunnel, in order", async () => {
		const attach = await openSpeech("tts:auto:auto");
		const origin = await attach();
		const bystander = await attach();
		await origin.startStream("speak", "O");
		origin.send({ type: "stream_push", id: "speak", chunks: 64 });
		await origin.frame("stream_done", "speak");
		bystander.send({ type: "ping", id: "probe" });
		await bystander.frame("pong", "probe");

		const indexes = Array.from({ length: 64 }, (_, index) => index);
		expect(chunks(origin).map(frame => frame.header.index)).toEqual(indexes);
		expect(chunks(origin).map(frame => Array.from(frame.payload!))).toEqual(
			indexes.map(index => [index, "O".charCodeAt(0)]),
		);
		expect(bystander.frames.map(frame => frame.header.type)).toEqual(["pong"]);
	}, 60_000);

	it.each([
		["stt:auto:auto", "stream_cancel"],
		["tts:auto:auto", "stream-cancel"],
	])(
		"%s: closing a tunnel with an open stream sends %s to the worker",
		async (key, cancelType) => {
			const tunnel = await (await openSpeech(key))();
			await tunnel.startStream("live", "L");
			const logged = (type: string) => async () => (await workerLog()).find(header => header.type === type);
			const workerId = (await waitFor(logged("stream_start"), "worker to log the stream start")).id;

			tunnel.close();

			expect((await waitFor(logged(cancelType), `${cancelType} in the worker`)).id).toBe(workerId);
		},
		60_000,
	);

	it("answers every request type a client can send", async () => {
		const tunnel = await (await openSpeech("stt:auto:auto"))();
		const replies = { ping: "pong", load: "downloaded", download: "downloaded", synthesize: "audio" };
		for (const [type, reply] of Object.entries(replies)) {
			tunnel.send({ type, id: type });
			expect((await tunnel.frame(reply, type)).header.type).toBe(reply);
		}
	}, 60_000);

	it("answers an unknown request with an error, but not input for a session that ended", async () => {
		const tunnel = await (await openSpeech("stt:auto:auto"))();
		for (const type of ["stream_audio", "stream_stop", "stream-push", "stream-end", "stream_cancel"]) {
			tunnel.send({ type, id: "ended" });
		}
		tunnel.send({ type: "from-a-newer-omp", id: "new" });
		expect((await tunnel.frame("error", "new")).header.error).toContain("from-a-newer-omp");
		expect(tunnel.frames).toHaveLength(1);
	}, 60_000);

	describe("the speech client's model load", () => {
		const client = new SttClient();

		beforeEach(async () => {
			// The daemon itself starts through the same resolver, so it must run before the fake worker is installed.
			daemon.track((await daemonClient()).welcome.daemon.pid);
			spyOn(workerClient, "resolveWorkerSpawnCmd").mockReturnValue({
				cmd: [process.execPath, WORKER],
				cwd: FIXTURES,
			});
		});

		afterEach(async () => {
			await client.terminate();
			mock.restore();
		});

		it("settles through a real daemon with the worker's answer", async () => {
			expect(await client.loadModel(MODEL)).toEqual({ ok: true });
			const broken: string = "broken";
			expect(await client.loadModel(broken as typeof MODEL)).toEqual({ ok: false, error: "broken model" });
		}, 60_000);

		it("downloads into the profile that asked while another profile's worker is running", async () => {
			const state = beginSettingsTest();
			const other = new SttClient();
			const profiles = [path.join(tempDir, "a"), path.join(tempDir, "b")];
			process.env.FAKE_FRAME_LOG = logPath;
			try {
				setAgentDir(profiles[0]!);
				expect(await client.downloadModel(MODEL)).toEqual({ ok: true });
				setAgentDir(profiles[1]!);
				expect(await other.downloadModel(MODEL)).toEqual({ ok: true });
				const downloads = (await workerLog()).filter(header => header.type === "download");
				expect(downloads.map(header => header.agentDir)).toEqual(profiles);
			} finally {
				await other.terminate();
				restoreSettingsTestState(state);
			}
		}, 60_000);

		it("does not wait for an older daemon that drops the request", async () => {
			// A busy daemon can decline the upgrade and keep serving newer clients; its speech module is version 1.
			const real = await daemonClient();
			const sent: unknown[] = [];
			const tunnel: Partial<DaemonTunnel> = {
				start: () => {},
				send: data => {
					if (data instanceof Uint8Array) new FrameDecoder().push(data, frame => sent.push(frame.header.type));
					return true;
				},
				unref: () => {},
				close: () => {},
			};
			const older: Partial<DaemonClient> = {
				welcome: { ...real.welcome, caps: { ...real.welcome.caps, speech: 1 } },
				open: request => real.open(request),
				release: lease => real.release(lease),
				attach: async () => tunnel as DaemonTunnel,
				onReconnect: () => () => {},
			};
			spyOn(daemonClientModule, "daemonClient").mockResolvedValue(older as DaemonClient);
			expect(await client.loadModel(MODEL)).toEqual({ ok: true });
			expect(sent).toEqual([]);
		}, 10_000);
	});

	it("passes a binary PCM payload through both hops byte-identical", async () => {
		const tunnel = await (await openSpeech("stt:auto:auto"))();
		// Larger than the decoders' initial buffer, and not a whole number of f32 samples.
		const payload = new Uint8Array(300_003);
		for (let at = 0; at < payload.length; at++) payload[at] = (at * 31 + (at >> 8)) & 0xff;
		tunnel.send({ type: "transcribe", id: "pcm", $pcm: "audio" }, payload);

		const reply = await tunnel.frame("transcription", "pcm");
		expect(reply.header).toEqual({ type: "transcription", id: "pcm", $pcm: "audio" });
		expect(Buffer.from(reply.payload!).equals(Buffer.from(payload))).toBe(true);
	}, 60_000);
});
