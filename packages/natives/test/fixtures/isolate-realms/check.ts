import { test } from "bun:test";
import { countOneMessage, makeCounter, sendOneLine } from "./use-addon";

// The class realm-mark.ts defines. This file must not load it, so only a fixture's realm can hold it.
const FIXTURE_CLASS = "IsolateRealmsFixture";

/** This realm keeps one, so a snapshot that reads class names at all must name it. */
class IsolateRealmsCheck {}
(globalThis as Record<string, unknown>).isolateRealmsCheck = new IsolateRealmsCheck();

test("reports whether a fixture's realm is still alive", async () => {
	// The addon keeps the references of the newest env that used it, so this realm uses it first: then no earlier
	// realm should stay referenced.
	countOneMessage(makeCounter());
	await sendOneLine();
	for (let pass = 0; pass < 3; pass++) {
		Bun.gc(true);
		// An event-loop turn, not a wait: Bun lets go of the previous file's realm, and runs napi finalizers, there.
		await Bun.sleep(0);
	}
	// A snapshot lists only live cells, each under its class name.
	const { nodeClassNames } = Bun.generateHeapSnapshot();
	console.log(`check realm seen: ${nodeClassNames.includes(IsolateRealmsCheck.name)}`);
	console.log(`fixture realm alive: ${nodeClassNames.includes(FIXTURE_CLASS)}`);
});
