import { expect, it } from "bun:test";
import { GenerationPeers, PeerAnchor, type PeerDown } from "@oh-my-pi/pi-coding-agent/mcp/host/generation-peers";
import { rejectionOf } from "../helpers/rejection";
import { ScriptedUpstreams, settle, stdioSpec } from "./scripted";
import { realDeps } from "./upstream-support";

it("retries a timed-out start after cleaning up a successful reply still in transit", async () => {
	const deps = realDeps();
	const upstreams = new ScriptedUpstreams();
	const anchor = new PeerAnchor(upstreams, deps);
	const inTransit = Promise.withResolvers<PeerDown>();
	let delay = true;
	const deliver = (message: PeerDown) => {
		if (delay) inTransit.resolve(message);
		else generation.receive(message);
	};
	const generation = new GenerationPeers(message => anchor.receive(message, deliver));
	anchor.bind(deliver);
	const spec = stdioSpec("delayed");
	const unit = generation.forUnit("session", spec);
	const caller = new AbortController();
	try {
		const first = rejectionOf(unit.start(spec, "modern", deps, caller.signal));
		const reply = await inTransit.promise;
		const abandoned = upstreams.last;
		delay = false;
		caller.abort();
		const retry = unit.start(spec, "modern", deps);
		await settle();
		generation.receive(reply);

		expect(await first).toBe(caller.signal.reason);
		const replacement = await retry;
		expect(abandoned.gone).toBe(true);
		expect(await replacement.request("tools/list", {})).toMatchObject({ tools: [{ name: "alpha" }] });
	} finally {
		generation.disconnect();
		await anchor.close();
	}
});
