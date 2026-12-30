/** Dependency tracking: what a computation reruns for, and what it stops rerunning for. */
import { describe, expect, it } from "bun:test";
import { batch, computed, createRoot, effect, onCleanup, signal } from "@oh-my-pi/pi-tui";

describe("reactive tracking", () => {
	it("runs a diamond's effect once per write, with both sides updated", () => {
		createRoot(dispose => {
			const a = signal(1);
			const left = computed(() => a() * 2);
			const right = computed(() => a() + 10);
			const seen: number[] = [];
			effect(() => {
				seen.push(left() + right());
			});
			a.set(2);
			a.set(3);
			expect(seen).toEqual([13, 16, 19]);
			dispose();
		});
	});

	it("keeps a guard's first-read position when it is read again after a nested computation read it", () => {
		createRoot(dispose => {
			const mode = signal<"a" | "b">("a");
			const input = signal(1);
			const isA = computed(() => mode() === "a");
			let expensiveRuns = 0;
			const expensive = computed(() => {
				expensiveRuns++;
				return input() * 2;
			});
			const mirror = computed(() => isA());
			const view = computed(() => {
				if (!isA()) return -1;
				const value = expensive();
				// `mirror` first runs here and reads `isA`; the read after it is a repeat, not a new source.
				mirror();
				isA();
				return value;
			});
			const seen: number[] = [];
			effect(() => {
				seen.push(view());
			});
			batch(() => {
				mode.set("b");
				input.set(5);
			});
			expect(seen).toEqual([2, -1]);
			expect(expensiveRuns).toBe(1);
			dispose();
		});
	});

	it("drops a source read again after a nested computation read it", () => {
		createRoot(dispose => {
			const on = signal(true);
			const s = signal(1);
			const plusOne = computed(() => s() + 1);
			const seen: number[] = [];
			effect(() => {
				if (!on()) {
					seen.push(0);
					return;
				}
				// `s`, then a computed that (first) runs inside this run and reads `s`, then `s` again.
				const first = s();
				const nested = plusOne();
				seen.push(first + nested + s());
			});
			s.set(2);
			expect(seen).toEqual([4, 7]);
			on.set(false);
			s.set(3);
			// No longer read: neither the direct reads nor the nested one keep the effect subscribed.
			expect(seen).toEqual([4, 7, 0]);
			dispose();
		});
	});

	it("follows a large source set as it grows and shrinks", () => {
		createRoot(dispose => {
			const inputs = Array.from({ length: 2_000 }, () => signal(1));
			const count = signal(inputs.length);
			const seen: number[] = [];
			const sum = computed(() => {
				let total = 0;
				for (let i = 0, n = count(); i < n; i++) total += inputs[i]!();
				return total;
			});
			effect(() => {
				seen.push(sum());
			});
			inputs[1999]!.set(2);
			count.set(10);
			inputs[1999]!.set(3);
			inputs[9]!.set(5);
			expect(seen).toEqual([2000, 2001, 10, 14]);
			dispose();
		});
	});

	it("recovers a computed that threw once a source it read before throwing changes", () => {
		createRoot(dispose => {
			const a = signal(-1);
			const b = signal(10);
			const guarded = computed(() => {
				const value = a();
				if (value < 0) throw new Error("negative");
				return value + b();
			});
			expect(() => guarded()).toThrow("negative");
			a.set(1);
			expect(guarded()).toBe(11);
			b.set(20);
			expect(guarded()).toBe(21);
			dispose();
		});
	});

	it("never runs a computed disposed before a pending recompute is pulled", () => {
		createRoot(dispose => {
			const s = signal(0);
			let runs = 0;
			let disposeOwner = () => {};
			effect(() => {
				if (s() === 1) disposeOwner();
			});
			const read = createRoot(disposeRoot => {
				disposeOwner = disposeRoot;
				return computed(() => {
					runs++;
					return s() * 2;
				});
			});
			const seen: number[] = [];
			effect(() => {
				seen.push(read());
			});
			s.set(1);
			// Disposed while dirty: the effect still holding it must not pull a recompute.
			expect(runs).toBe(1);
			expect(seen).toEqual([0]);
			dispose();
		});
	});

	it("tears down what a run created after disposing its own owner", () => {
		const s = signal(0);
		let runs = 0;
		let cleanups = 0;
		let innerRuns = 0;
		const read = createRoot(disposeOwner =>
			computed(() => {
				runs++;
				if (s() === 1) {
					disposeOwner();
					onCleanup(() => cleanups++);
					effect(() => {
						s();
						innerRuns++;
					});
				}
				return "same";
			}),
		);
		createRoot(dispose => {
			effect(() => {
				read();
			});
			s.set(1);
			expect(cleanups).toBe(1);
			const settled = innerRuns;
			s.set(2);
			s.set(3);
			expect(innerRuns).toBe(settled);
			expect(runs).toBe(2);
			dispose();
		});
	});

	it("reruns effects in the order they subscribed, one that left and came back last", () => {
		createRoot(dispose => {
			const s = signal(0);
			const bReads = signal(true);
			const order: string[] = [];
			for (const name of ["a", "b", "c"]) {
				effect(() => {
					if (name !== "b" || bReads()) s();
					order.push(name);
				});
			}
			order.length = 0;
			s.set(1);
			expect(order).toEqual(["a", "b", "c"]);
			bReads.set(false);
			bReads.set(true);
			order.length = 0;
			s.set(2);
			expect(order).toEqual(["a", "c", "b"]);
			dispose();
		});
	});

	it("stops a disposed effect from rerunning", () => {
		const s = signal(0);
		let runs = 0;
		createRoot(dispose => {
			effect(() => {
				runs++;
				s();
			});
			dispose();
		});
		s.set(1);
		expect(runs).toBe(1);
	});
	it("never runs a computation disposed by a source refresh while checking", () => {
		const s = signal(0);
		const t = signal(0);
		let runs = 0;
		let disposeOwner = () => {};
		const source = computed(() => {
			if (s() === 1) {
				// Dirty the dependent (it also reads `t`), then dispose its owner —
				// the For/Index shape: a structural rerun updates a reused signal and
				// disposes the removed entry's computations.
				t.set(5);
				disposeOwner();
			}
			return s();
		});
		const derived = createRoot(disposeRoot => {
			disposeOwner = disposeRoot;
			return computed(() => {
				runs++;
				source();
				return t() * 2;
			});
		});
		derived();
		s.set(1);
		// The pull refreshes `source`, which dirties and disposes `derived`: the pull
		// must return the last value, never a run of the dead computation.
		expect(derived()).toBe(0);
		expect(runs).toBe(1);
	});

	it("stops refreshing its remaining sources once a source refresh disposed it", () => {
		const s = signal(0);
		const u = signal(0);
		let downstreamRuns = 0;
		let disposeOwner = () => {};
		const disposer = computed(() => {
			if (s() === 1) disposeOwner();
			return s();
		});
		const downstream = computed(() => {
			downstreamRuns++;
			return u();
		});
		const derived = createRoot(disposeRoot => {
			disposeOwner = disposeRoot;
			return computed(() => {
				disposer();
				return downstream();
			});
		});
		derived();
		s.set(1);
		u.set(1);
		// `disposer` disposes `derived` without dirtying it; the check must stop instead
		// of refreshing `downstream` for a dead observer.
		derived();
		expect(downstreamRuns).toBe(1);
	});

	it("checks the new guard first after a computation changes read order", () => {
		createRoot(dispose => {
			const useBFirst = signal(false);
			const a = signal(1);
			const b = signal(1);
			let aRuns = 0;
			let bRuns = 0;
			const compA = computed(() => {
				aRuns++;
				return a();
			});
			const compB = computed(() => {
				bRuns++;
				return b();
			});
			const view = computed(() => {
				if (useBFirst()) {
					if (compB() === 0) return -1;
					return compA();
				}
				if (compA() === 0) return -1;
				return compB();
			});
			expect(view()).toBe(1);
			// Reorder sources to `[useBFirst, compB, compA]` while both computeds are clean (no nested run).
			useBFirst.set(true);
			expect(view()).toBe(1);
			expect(aRuns).toBe(1);
			expect(bRuns).toBe(1);
			// Now `compB` precedes `compA`: setting `b = 0` must short-circuit without recomputing `compA`.
			batch(() => {
				b.set(0);
				a.set(2);
			});
			expect(view()).toBe(-1);
			expect(bRuns).toBe(2);
			expect(aRuns).toBe(1);
			dispose();
		});
	});

	it("handles zero-dependency computeds and computations shrinking to zero sources", () => {
		createRoot(dispose => {
			const constant = computed(() => 42);
			const dynamic = signal(1);
			const seen: number[] = [];
			effect(() => {
				seen.push(constant() + dynamic());
			});
			dynamic.set(2);
			expect(seen).toEqual([43, 44]);

			// Shrink an active computation down to zero sources via an untracked flag.
			let readSignal = true;
			let runs = 0;
			effect(() => {
				runs++;
				if (readSignal) dynamic();
			});
			expect(runs).toBe(1);
			readSignal = false;
			dynamic.set(3);
			expect(runs).toBe(2);
			dynamic.set(4);
			expect(runs).toBe(2);
			dispose();
		});
	});

	it("preserves subscriptions when a reentrant run shortens the same computation's source list", () => {
		createRoot(dispose => {
			const s = signal(0);
			const a = signal(10);
			const b = signal(20);
			const trigger = signal(0);
			let mode: "init" | "outer" | "inner" | "after" = "init";
			let runs = 0;
			const target = computed(() => {
				runs++;
				const v = s();
				if (mode === "init") return v + a() + b();
				if (mode === "outer") {
					mode = "inner";
					trigger.set(1);
					mode = "after";
					// Inner run shortened `sources` to `[s]`; outer continues reading `a`.
					return v + a();
				}
				if (mode === "inner") return v;
				return v + a();
			});
			effect(() => {
				if (trigger() === 1) {
					s.set(2);
					target();
				}
			});
			expect(target()).toBe(30);
			// Mark `target` dirty without triggering `effect`, then pull directly so `trigger.set(1)` flushes reentrantly.
			s.set(1);
			mode = "outer";
			expect(target()).toBe(11);
			const afterReentrant = runs;
			// Outer run finished last with `[s, a]`: `b` was dropped, `a` must still trigger recomputes.
			b.set(200);
			expect(target()).toBe(11);
			expect(runs).toBe(afterReentrant);
			a.set(100);
			expect(target()).toBe(102);
			expect(runs).toBe(afterReentrant + 1);
			dispose();
		});
	});
});

describe("reactive errors", () => {
	it("rethrows a computed's error on every read until a source recovers", () => {
		const fail = signal(true);
		const items = computed<string[]>(() => {
			if (fail()) throw new Error("boom");
			return ["ok"];
		});
		expect(() => items()).toThrow("boom");
		// Regression (#20625): the second read returned a cached `undefined`.
		expect(() => items()).toThrow("boom");
		fail.set(false);
		expect(items()).toEqual(["ok"]);
	});

	it("reruns an observer that caught the error once the computed recovers to its old value", () => {
		createRoot(dispose => {
			const fail = signal(false);
			const label = computed(() => {
				if (fail()) throw new Error("boom");
				return "ok";
			});
			const seen: string[] = [];
			effect(() => {
				try {
					seen.push(label());
				} catch {
					seen.push("error");
				}
			});
			fail.set(true);
			fail.set(false);
			expect(seen).toEqual(["ok", "error", "ok"]);
			dispose();
		});
	});

	it("runs every queued effect when one throws, then surfaces the error", () => {
		createRoot(dispose => {
			const count = signal(0);
			let after = 0;
			effect(() => {
				if (count() === 1) throw new Error("boom");
			});
			effect(() => {
				after = count();
			});
			expect(() => batch(() => count.set(1))).toThrow("boom");
			expect(after).toBe(1);
			count.set(2);
			expect(after).toBe(2);
			dispose();
		});
	});

	it("does not rerun an effect whose own cleanup disposed its root", () => {
		const count = signal(0);
		let runs = 0;
		createRoot(dispose =>
			effect(() => {
				count();
				runs++;
				onCleanup(dispose);
			}),
		);
		count.set(1);
		count.set(2);
		expect(runs).toBe(1);
	});

	it("does not run an effect that its root's epoch read disposed", () => {
		const tick = signal(0);
		let runs = 0;
		let disposeRoot = (): void => {};
		createRoot(
			dispose => {
				disposeRoot = dispose;
				effect(() => {
					runs++;
				});
			},
			() => {
				const now = tick();
				if (now === 1) disposeRoot();
				return now;
			},
		);
		expect(runs).toBe(1);
		tick.set(1);
		tick.set(2);
		expect(runs).toBe(1);
	});
});
