		vi.spyOn(piNatives.RunTrace.prototype, "version").mockImplementation(function (this: piNatives.RunTrace) {
			const seq = nativeVersion.call(this);
			if (landed) {
				queueMicrotask(() => fs.writeFileSync(release, ""));
				return seq;
			}
			// Simulate a native event landing right after a probe. Revisions never go back, so it must be a new one.
			landed = seq - 1 > probed;
			probed = landed ? seq - 1 : seq;
			return probed;
		});
