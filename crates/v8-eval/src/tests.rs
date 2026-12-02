//! In-process unit and integration tests for `V8SandboxRuntime`, ES module
//! loading, resource limits, cancellation, and console/table formatting.

use std::{cell::RefCell, rc::Rc, sync::mpsc, time::Duration};

use crate::{
	protocol::{BridgeOp, RawJson, RunRequest, V8ErrorPayload, V8Inbound, V8Outbound},
	runtime::V8SandboxRuntime,
};

struct TestHarness {
	rt:     V8SandboxRuntime,
	rx:     mpsc::Receiver<V8Inbound>,
	events: Rc<RefCell<Vec<V8Outbound>>>,
}

impl TestHarness {
	fn new(max_heap_mb: u64) -> Self {
		Self::with_bridge(max_heap_mb, |_, _, _| {})
	}

	fn with_bridge(
		max_heap_mb: u64,
		mut on_bridge: impl FnMut(&str, &BridgeOp, &mpsc::Sender<V8Inbound>) + 'static,
	) -> Self {
		let events = Rc::new(RefCell::new(Vec::new()));
		let events_clone = Rc::clone(&events);
		let (tx, rx) = mpsc::channel();
		let rt = V8SandboxRuntime::new(
			max_heap_mb,
			Box::new(move |msg| {
				if let V8Outbound::BridgeCall { id, op, .. } = &msg {
					on_bridge(id, op, &tx);
				}
				events_clone.borrow_mut().push(msg);
				Ok(())
			}),
		)
		.expect("runtime");
		Self { rt, rx, events }
	}

	fn run(&mut self, run_id: &str, code: &str) -> Vec<V8Outbound> {
		self.run_as(run_id, code, "test.js", true).0
	}

	fn run_as(
		&mut self,
		run_id: &str,
		code: &str,
		filename: &str,
		emit_completion: bool,
	) -> (Vec<V8Outbound>, bool) {
		self.events.borrow_mut().clear();
		let should_close = self
			.rt
			.run_cell(&run_req(run_id, code, filename, emit_completion), &self.rx);
		(self.events.borrow().clone(), should_close)
	}
}

fn run_req(run_id: &str, code: &str, filename: &str, emit_completion: bool) -> RunRequest {
	RunRequest {
		run_id:                run_id.to_string(),
		code:                  code.to_string(),
		filename:              filename.to_string(),
		suppress_final_expr:   false,
		emit_completion_value: emit_completion,
		preludes:              None,
	}
}

fn assert_ok(out: &[V8Outbound]) {
	assert!(
		out.iter()
			.any(|m| matches!(m, V8Outbound::Result { ok: true, .. })),
		"expected ok result, got {out:?}"
	);
}

fn assert_err(out: &[V8Outbound], pred: impl Fn(&V8ErrorPayload) -> bool) {
	assert!(
		out.iter().any(|m| {
			matches!(m, V8Outbound::Result { ok: false, error: Some(err), .. } if pred(err))
		}),
		"expected matching error result, got {out:?}"
	);
}

fn text_output(out: &[V8Outbound]) -> String {
	out.iter()
		.filter_map(|m| match m {
			V8Outbound::Text { chunk, .. } => Some(chunk.as_str()),
			_ => None,
		})
		.collect()
}

#[test]
fn persistent_state_and_final_expr() {
	let mut h = TestHarness::new(64);

	let out1 = h.run("r1", "var x = 7; __omp_set_final_expr__((x));");
	assert_ok(&out1);
	assert_eq!(text_output(&out1).trim(), "7");

	let out2 = h.run("r2", "__omp_set_final_expr__((x * 6));");
	assert_ok(&out2);
	assert_eq!(text_output(&out2).trim(), "42");
}

#[test]
fn host_globals_absent_and_dynamic_import_rejected() {
	let mut h = TestHarness::new(64);
	let out = h.run(
		"r1",
		"__omp_set_final_expr__(({ bun: typeof Bun, deno: typeof Deno, proc: typeof process, req: \
		 typeof require, f: typeof fetch, ws: typeof WebSocket, wasm: typeof WebAssembly, st: \
		 typeof setTimeout, v8raw: typeof __v8_call_tool }));",
	);
	let text = text_output(&out);
	assert!(!text.is_empty(), "text output");
	assert!(
		text.contains("bun: 'undefined'")
			|| text.contains("bun: \"undefined\"")
			|| text.contains("bun: undefined"),
		"got: {text}"
	);
	assert!(
		text.contains("wasm: 'undefined'")
			|| text.contains("wasm: \"undefined\"")
			|| text.contains("wasm: undefined"),
		"got: {text}"
	);
	assert!(!text.contains("function"), "unexpected function in {text}");
}

#[test]
fn dynamic_module_import_roundtrip_and_rejection() {
	let mut h = TestHarness::with_bridge(64, |id, op, tx| {
		let BridgeOp::LoadModule { specifier, .. } = op else {
			return;
		};
		if specifier == "local://entry.js" {
			let _ = tx.send(V8Inbound::ToolReply {
				id:    id.to_string(),
				ok:    true,
				value: RawJson::parse(
					r#"{"entry":"local://entry.js","modules":[{"key":"local://dep.js","source":"export const base = 40;"},{"key":"local://entry.js","source":"import { base } from 'local://dep.js'; export const answer = base + 2;"}]}"#,
				),
				error: None,
			});
		} else {
			let _ = tx.send(V8Inbound::ToolReply {
				id:    id.to_string(),
				ok:    false,
				value: None,
				error: Some(V8ErrorPayload::named("TypeError", "bare import not allowed")),
			});
		}
	});

	let (out1, _) = h.run_as(
		"r_mod",
		"(async () => { const m = await import('local://entry.js'); \
		 __omp_set_final_expr__((m.answer)); })()",
		"cell.js",
		true,
	);
	assert_ok(&out1);
	assert_eq!(text_output(&out1).trim(), "42");

	let (out2, _) = h.run_as("r_bad", "import('node:fs')", "cell.js", true);
	assert_err(&out2, |err| err.message.contains("bare import not allowed"));
}

#[test]
fn tool_call_and_url_roundtrip() {
	let mut h = TestHarness::with_bridge(64, |id, op, tx| {
		if let BridgeOp::Tool { name, .. } = op {
			assert_eq!(name, "echo");
			let _ = tx.send(V8Inbound::ToolReply {
				id:    id.to_string(),
				ok:    true,
				value: RawJson::parse(r#"{"ok":123}"#),
				error: None,
			});
		}
	});

	let out = h.run(
		"r1",
		"(async () => { const res = await tool.echo({ a: 1 }); __omp_set_final_expr__((res.ok)); \
		 })()",
	);
	assert_ok(&out);
	assert_eq!(text_output(&out).trim(), "123");
}

#[test]
fn infinite_loop_cancelled_via_tracker() {
	let mut h = TestHarness::new(64);
	let tracker = h.rt.tracker();
	std::thread::spawn(move || {
		std::thread::sleep(Duration::from_millis(50));
		tracker.handle_async_inbound(&V8Inbound::Cancel { run_id: "r_inf".into() });
	});

	let (out, _) = h.run_as("r_inf", "while (true) {}", "inf.js", false);
	assert_err(&out, |err| err.name.as_deref() == Some("AbortError"));
}

#[test]
fn heap_limit_enforced_cleanly() {
	let mut h = TestHarness::new(16);
	let (out, should_close) = h.run_as(
		"r_oom",
		"const arr = []; while (true) { arr.push(new Array(10000).fill('x')); }",
		"oom.js",
		false,
	);
	assert!(should_close, "heap limit must retire isolate instead of ratcheting");
	assert_err(&out, |err| {
		err.name.as_deref() == Some("RangeError") && err.message.contains("heap limit exceeded")
	});
}

#[test]
fn deadlocked_promise_fails_cleanly() {
	let mut h = TestHarness::new(64);
	let out = h.run("r_hang", "new Promise(() => {})");
	assert_err(&out, |err| err.message.contains("no pending host operations"));
}

#[test]
fn array_buffer_allocation_capped_and_atob_error_clean() {
	let mut h = TestHarness::new(16);

	let out_ab = h.run("r_ab", "new Uint8Array(64 * 1024 * 1024)");
	assert_err(&out_ab, |err| err.name.as_deref() == Some("RangeError"));

	let out_atob = h.run("r_atob", "atob('a')");
	assert_err(&out_atob, |err| err.name.as_deref() == Some("InvalidCharacterError"));
}

#[test]
fn early_return_and_trailing_promise_emit_values() {
	let mut h = TestHarness::new(64);

	let out_ret =
		h.run("r_ret", "(async () => { if (true) return 42; __omp_set_final_expr__((99)); })()");
	assert_eq!(text_output(&out_ret).trim(), "42");

	let out_p = h.run("r_p", "__omp_set_final_expr__((Promise.resolve(99)));");
	assert_eq!(text_output(&out_p).trim(), "99");
}

#[test]
fn typed_display_frames_and_value_inspection() {
	let mut h = TestHarness::new(64);
	let code = r#"
		console.table([{ a: 1, b: "x" }]);
		print({ type: "image", mimeType: "image/png", data: new Uint8Array([1, 2, 3]) });
		log("hi");
		phase("step 1");
		const cyc = { m: new Map([["k", 42n]]), s: new Set([1]), u: new Uint8Array([9, 8]), get boom() { throw new Error("no"); } };
		cyc.self = cyc;
		print(cyc);
	"#;
	let out = h.run("r_fmt", code);
	assert_ok(&out);
	assert!(out.iter().any(|m| matches!(
		m,
		V8Outbound::Table { heads, rows, .. }
			if heads == &["(index)", "a", "b"] && rows == &[vec!["0", "1", "\"x\""]]
	)));
	assert!(out.iter().any(|m| matches!(
		m,
		V8Outbound::Image { mime_type, data, .. } if mime_type == "image/png" && data == "AQID"
	)));
	assert!(out.iter().any(|m| matches!(
		m,
		V8Outbound::Status { op, text, .. } if op == "log" && text == "hi"
	)));
	assert!(out.iter().any(|m| matches!(
		m,
		V8Outbound::Status { op, text, .. } if op == "phase" && text == "step 1"
	)));
	let all_text = text_output(&out);
	assert!(all_text.contains("<image image/png>"));
	assert!(all_text.contains("[Circular]"));
	assert!(all_text.contains("Map(1)"));
	assert!(all_text.contains("42n"));
	assert!(all_text.contains("Set(1)"));
	assert!(all_text.contains("Uint8Array(2) [ 9, 8 ]"));
	assert!(all_text.contains("boom: [Thrown]"));
}

#[test]
fn bounded_table_dag_inspection_and_oversized_frames_keep_isolate_healthy() {
	let mut h = TestHarness::new(64);
	// Sparse array table + acyclic DAG inspection stay bounded and return ok.
	let out1 = h.run(
		"r_bounds",
		r#"
			var keep = 123;
			const sparse = [];
			sparse[1_000_000] = { x: 1 };
			console.table(sparse);
			let dag = [1, 2];
			for (let i = 0; i < 6; i++) dag = Array(100).fill(dag);
			print(dag);
			log("a".repeat(200_000));
			"ok"
		"#,
	);
	assert_ok(&out1);
	assert!(out1.iter().any(|m| matches!(
		m,
		V8Outbound::Status { op, text, .. } if op == "log" && text.ends_with("...[truncated]")
	)));
	// Oversized write() (both raw UTF-8 and 6x JSON-escaped control chars)
	// and oversized import() specifiers reject their Promises with RangeError
	// without hanging or killing the isolate, and repeated huge console.log
	// arguments stay within one bounded line budget.
	let out2 = h.run(
		"r_big",
		r#"
			(async () => {
				let caughtRaw = "";
				try { await write("local://big.txt", "x".repeat(16 * 1024 * 1024)); }
				catch (e) { caughtRaw = e.name; }
				let caughtEsc = "";
				try { await write("local://esc.txt", "\u0001".repeat(3 * 1024 * 1024)); }
				catch (e) { caughtEsc = e.name; }
				let caughtImp = "";
				try { await import("local://" + "a".repeat(70 * 1024)); }
				catch (e) { caughtImp = e.name; }
				const big = "z".repeat(200 * 1024);
				console.log(big, big, big, big);
				__omp_set_final_expr__((`${keep}:${caughtRaw}:${caughtEsc}:${caughtImp}`));
			})()
		"#,
	);
	assert_ok(&out2);
	let text2 = text_output(&out2);
	assert!(text2.contains("123:RangeError:RangeError:RangeError"));
	assert!(text2.len() < 512 * 1024, "console output exceeded budget: {}", text2.len());
}

#[test]
fn failed_module_instantiation_or_eval_evicts_cache_for_retry() {
	let mut attempt = 0usize;
	let mut h = TestHarness::with_bridge(64, move |id, op, tx| {
		if let BridgeOp::LoadModule { specifier, .. } = op
			&& specifier == "local://flaky.js"
		{
			attempt += 1;
			let source = if attempt == 1 {
				"throw new Error('boom on first load');"
			} else {
				"export const ok = 77;"
			};
			let payload = format!(
				r#"{{"entry":"local://flaky.js","modules":[{{"key":"local://flaky.js","source":"{source}"}}]}}"#
			);
			let _ = tx.send(V8Inbound::ToolReply {
				id:    id.to_string(),
				ok:    true,
				value: RawJson::parse(&payload),
				error: None,
			});
		}
	});

	let (out1, _) = h.run_as("r_fail", "import('local://flaky.js')", "cell.js", true);
	assert_err(&out1, |err| err.message.contains("boom on first load"));

	let (out2, _) = h.run_as(
		"r_retry",
		"(async () => { const m = await import('local://flaky.js'); __omp_set_final_expr__((m.ok)); \
		 })()",
		"cell.js",
		true,
	);
	assert_ok(&out2);
	assert_eq!(text_output(&out2).trim(), "77");
}

#[test]
fn stale_cancel_does_not_abort_next_run() {
	let mut h = TestHarness::new(64);
	let tracker = h.rt.tracker();
	tracker.handle_async_inbound(&V8Inbound::Cancel { run_id: "r_stale".into() });
	let out = h.run("r_fresh", "__omp_set_final_expr__((21 * 2));");
	assert_ok(&out);
	assert_eq!(text_output(&out).trim(), "42");
}

#[test]
fn direct_import_of_pending_tla_dependency_succeeds_even_if_parent_throws() {
	let mut gate_id: Option<String> = None;
	let mut h = TestHarness::with_bridge(64, move |id, op, tx| match op {
		BridgeOp::LoadModule { specifier, .. } if specifier == "local://parent.js" => {
			let payload = r#"{"entry":"local://parent.js","modules":[{"key":"local://dep.js","source":"const g = await read('local://gate'); export const val = Number(g);"},{"key":"local://parent.js","source":"import { val } from 'local://dep.js'; throw new Error('parent failed after ' + val);"}]}"#;
			let _ = tx.send(V8Inbound::ToolReply {
				id:    id.to_string(),
				ok:    true,
				value: RawJson::parse(payload),
				error: None,
			});
		},
		BridgeOp::LoadModule { specifier, .. } if specifier == "local://dep.js" => {
			let payload = r#"{"entry":"local://dep.js","modules":[{"key":"local://dep.js","source":"const g = await read('local://gate'); export const val = Number(g);"}]}"#;
			let _ = tx.send(V8Inbound::ToolReply {
				id:    id.to_string(),
				ok:    true,
				value: RawJson::parse(payload),
				error: None,
			});
			if let Some(gid) = gate_id.take() {
				let _ = tx.send(V8Inbound::ToolReply {
					id:    gid,
					ok:    true,
					value: RawJson::parse(r#""99""#),
					error: None,
				});
			}
		},
		BridgeOp::Read { path, .. } if path == "local://gate" => {
			gate_id = Some(id.to_string());
		},
		BridgeOp::Read { path, .. } if path == "local://sync" => {
			let _ = tx.send(V8Inbound::ToolReply {
				id:    id.to_string(),
				ok:    true,
				value: RawJson::parse(r#""ok""#),
				error: None,
			});
		},
		_ => {},
	});

	let code = r#"(async () => {
		const pParent = import("local://parent.js");
		await read("local://sync");
		const pDep = import("local://dep.js");
		const [depRes, parentRes] = await Promise.allSettled([pDep, pParent]);
		const depAgain = await import("local://dep.js");
		__omp_set_final_expr__(JSON.stringify({
			depStatus: depRes.status,
			depVal: depRes.status === "fulfilled" ? depRes.value.val : null,
			depAgainVal: depAgain.val,
			parentStatus: parentRes.status,
			parentErr: parentRes.status === "rejected" ? String(parentRes.reason?.message ?? parentRes.reason) : null,
		}));
	})()"#;
	let (out, _) = h.run_as("r_tla_dep", code, "cell.js", true);
	assert_ok(&out);
	let parsed: serde_json::Value = serde_json::from_str(text_output(&out).trim()).unwrap();
	assert_eq!(parsed["depStatus"], "fulfilled");
	assert_eq!(parsed["depVal"], 99);
	assert_eq!(parsed["depAgainVal"], 99);
	assert_eq!(parsed["parentStatus"], "rejected");
	assert!(
		parsed["parentErr"]
			.as_str()
			.unwrap()
			.contains("parent failed after 99")
	);
}

#[test]
fn terminal_escapes_are_stripped_or_rejected_across_display_and_bridge_channels() {
	let mut h = TestHarness::with_bridge(64, |id, op, tx| {
		if let BridgeOp::Write { data, .. } = op {
			let _ = tx.send(V8Inbound::ToolReply {
				id:    id.to_string(),
				ok:    true,
				value: RawJson::parse(&serde_json::to_string(&data).unwrap()),
				error: None,
			});
		}
	});
	let code = r#"(async () => {
		log("hello \x1b]52;c;ZGF0YQ==\x07world\x1b[31m!");
		phase("step \x1b[2J1");
		const outWritten = await write("out://", "ok \x1b[31mred\x1b[0m\nline2");
		let badReadPath = false;
		try { await read("local://bad\x1b[31m.txt"); } catch { badReadPath = true; }
		let badWritePath = false;
		try { await write("local://bad\x07.txt", "x"); } catch { badWritePath = true; }
		let badPrelude = false;
		try { await __omp_prelude__("bad\x1b[31m", {}); } catch { badPrelude = true; }
		console.log({ ["\x1b]52;c;eA==\x07key"]: "a".repeat(120) });
		__omp_set_final_expr__(JSON.stringify({ outWritten, badReadPath, badWritePath, badPrelude }));
	})()"#;
	let (out, _) = h.run_as("r_term_esc", code, "cell.js", true);
	assert_ok(&out);
	let status_texts: Vec<&str> = out
		.iter()
		.filter_map(|m| match m {
			V8Outbound::Status { text, .. } => Some(text.as_str()),
			_ => None,
		})
		.collect();
	assert_eq!(status_texts, vec!["hello world!", "step 1"]);
	let json_views: Vec<&str> = out
		.iter()
		.filter_map(|m| match m {
			V8Outbound::JsonView { value, .. } => Some(value.as_str()),
			_ => None,
		})
		.collect();
	assert!(
		json_views
			.iter()
			.all(|v| !v.contains("52;c;") && !v.contains("\\u001b")),
		"JsonView must be suppressed when JSON payload contains terminal control chars: \
		 {json_views:?}"
	);
	let text = text_output(&out);
	let last_line = text.lines().last().unwrap();
	let parsed: serde_json::Value = serde_json::from_str(last_line).unwrap();
	assert_eq!(parsed["outWritten"], "ok red\nline2");
	assert_eq!(parsed["badReadPath"], true);
	assert_eq!(parsed["badWritePath"], true);
	assert_eq!(parsed["badPrelude"], true);
}

#[test]
fn object_prototype_proxy_traps_cannot_leak_unwrapped_array_buffer_constructor() {
	let mut h = TestHarness::new(32);
	let code = r#"
		let leaked = null;
		Object.defineProperty(Object.prototype, "get", {
			configurable: true,
			value(target, prop) {
				leaked = target;
				return target[prop];
			},
		});
		try {
			void ArrayBuffer.prototype;
			void SharedArrayBuffer.prototype;
		} finally {
			delete Object.prototype.get;
		}
		leaked === null
	"#;
	let (out, _) = h.run_as("r_proxy_proto", code, "cell.js", true);
	assert_ok(&out);
	assert_eq!(text_output(&out).trim(), "true");
}

#[test]
fn reentrant_console_and_oversized_codec_or_yaml_inputs_are_bounded() {
	let mut h = TestHarness::new(16);
	let code = r#"(async () => {
		let reentered = 0;
		const tricky = {
			toJSON() {
				if (reentered++ < 5) console.log({ nested: "a".repeat(120) });
				return { ok: true };
			},
			get x() {
				if (reentered++ < 10) console.table([{ a: 1 }]);
				return 1;
			},
		};
		console.log(tricky);
		console.table([tricky]);

		let decodeRejected = false;
		try {
			new TextDecoder().decode(new Uint8Array(3 * 1024 * 1024));
		} catch (e) {
			decodeRejected = e instanceof RangeError;
		}
		let yamlDepthRejected = false;
		try {
			YAML.parse("[".repeat(80) + "]".repeat(80));
		} catch (e) {
			yamlDepthRejected = e instanceof SyntaxError;
		}
		let writePathRejected = false;
		try {
			await write("local://" + "a".repeat(70 * 1024), "hi");
		} catch (e) {
			writePathRejected = e instanceof RangeError;
		}
		__omp_set_final_expr__(JSON.stringify({ decodeRejected, yamlDepthRejected, writePathRejected }));
	})()"#;
	let (out, _) = h.run_as("r_bounds", code, "cell.js", true);
	assert_ok(&out);
	let text = text_output(&out);
	let last_line = text.lines().last().unwrap();
	let parsed: serde_json::Value = serde_json::from_str(last_line).unwrap();
	assert_eq!(parsed["decodeRejected"], true);
	assert_eq!(parsed["yamlDepthRejected"], true);
	assert_eq!(parsed["writePathRejected"], true);
}

#[test]
fn minimal_icu_data_supports_unicode_timezones_and_en_intl() {
	let mut h = TestHarness::new(64);
	let code = r#"(async () => {
		const nfc = "\u0065\u0301".normalize("NFC");
		const greek = /\p{Script=Greek}/u.test("Ω");
		const dt = new Intl.DateTimeFormat("en-US", {
			timeZone: "America/New_York",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			hour12: false,
		}).format(new Date(0));
		const num = new Intl.NumberFormat("en-US").format(1234.5);
		const cmp = new Intl.Collator("en").compare("a", "b");
		const enFr = new Intl.DisplayNames(["en"], { type: "language" }).of("fr");
		const jaFr = new Intl.DisplayNames(["ja"], { type: "language" }).of("fr");
		__omp_set_final_expr__(JSON.stringify({ nfc, greek, dt, num, cmp, enFr, jaFr }));
	})()"#;
	let (out, _) = h.run_as("r_icu", code, "cell.js", true);
	assert_ok(&out);
	let text = text_output(&out);
	let parsed: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
	assert_eq!(parsed["nfc"], "\u{00e9}");
	assert_eq!(parsed["greek"], true);
	assert!(parsed["dt"].as_str().unwrap().contains("1969"));
	assert_eq!(parsed["num"], "1,234.5");
	assert_eq!(parsed["cmp"], -1);
	assert_eq!(parsed["enFr"], "French");
	// `lang/ja.res` is stripped from `icudt78l-minimal.dat`; if
	// `librusty_v8.a`'s full `icudtl_dat.o` were linked in (e.g. after an ICU
	// major version bump), `jaFr` would resolve to "フランス語".
	assert_ne!(
		parsed["jaFr"], "フランス語",
		"full ICU data was linked instead of icudt78_dat override"
	);
}
