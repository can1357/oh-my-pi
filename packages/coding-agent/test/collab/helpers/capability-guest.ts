/**
 * A raw guest over the in-memory relay that asks for collab capabilities in its hello, for the host
 * capability suites. Register `cleanupCollab` as `afterEach`: the socket closes with it.
 */
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import type { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import {
	COLLAB_PROTO,
	type CollabCapability,
	type CollabControlOp,
	type CollabFrame,
	parseCollabLink,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { onCleanup } from "../../helpers/ucodingagen12";
import { waitFor } from "./throttled-host";

export interface CapabilityGuest {
	socket: CollabSocket;
	frames: CollabFrame[];
	/** `welcome.capabilities`: what the host granted. */
	capabilities: CollabCapability[] | undefined;
	/** Send one `control` request and resolve with its `control-reply`. */
	control(op: CollabControlOp): Promise<CollabFrame | undefined>;
}

/** Join `host`'s room, asking for `capabilities`; `writer` adds the write token. Resolves once welcomed. */
export async function joinAsking(
	host: { host: CollabHost; writeToken?: string },
	writer: boolean,
	capabilities?: string[],
): Promise<CapabilityGuest> {
	const parsed = parseCollabLink(host.host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key: await importRoomKey(parsed.key) });
	onCleanup(() => socket.close());
	const frames: CollabFrame[] = [];
	socket.onFrame = frame => {
		frames.push(frame);
	};
	socket.onOpen = () =>
		socket.send({
			t: "hello",
			proto: COLLAB_PROTO,
			name: "phone",
			writeToken: writer ? host.writeToken : undefined,
			...(capabilities ? { capabilities } : {}),
		});
	socket.connect();
	await waitFor(() => frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");
	const welcome = frames.find(frame => frame.t === "welcome");
	let reqId = 0;
	return {
		socket,
		frames,
		capabilities: welcome?.t === "welcome" ? welcome.capabilities : undefined,
		async control(op) {
			const id = ++reqId;
			socket.send({ t: "control", reqId: id, op });
			const reply = () => frames.find(frame => frame.t === "control-reply" && frame.reqId === id);
			await waitFor(() => reply() !== undefined, `no reply to control request ${id}`);
			return reply();
		},
	};
}
