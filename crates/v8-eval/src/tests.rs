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
		 typeof require, f: typeof fetch, ws: typeof WebSocket, v8raw: typeof __v8_call_tool }));",
	);
	let text = text_output(&out);
	assert!(!text.is_empty(), "text output");
	assert!(
		text.contains("bun: 'undefined'")
			|| text.contains("bun: \"undefined\"")
			|| text.contains("bun: undefined"),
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

#[test]
fn resizable_buffers_and_page_allocator_committed_budget_are_enforced() {
	let mut h = TestHarness::new(16);
	let stats = crate::runtime::page_memory_stats();
	assert!(stats.allocated_calls > 0);
	assert!(stats.reserved_bytes > 0);
	assert!(stats.committed_bytes > 0);
	assert!(stats.committed_limit < usize::MAX);

	let code = r"
		const ab = new ArrayBuffer(4096, { maxByteLength: 65536 });
		ab.resize(32768);
		const resizedUp = ab.byteLength;
		ab.resize(4096);
		const resizedDown = ab.byteLength;

		const sab = new SharedArrayBuffer(4096, { maxByteLength: 65536 });
		sab.grow(16384);
		const sabGrown = sab.byteLength;

		let singleOversized = false;
		try { new ArrayBuffer(0, { maxByteLength: 17 * 1024 * 1024 }); }
		catch (e) { singleOversized = e instanceof RangeError; }

		__omp_set_final_expr__(JSON.stringify({
			resizedUp,
			resizedDown,
			sabGrown,
			singleOversized,
		}));
	";
	let out = h.run("r_rab_ok", code);
	assert_ok(&out);
	let parsed: serde_json::Value = serde_json::from_str(text_output(&out).trim()).unwrap();
	assert_eq!(parsed["resizedUp"], 32768);
	assert_eq!(parsed["resizedDown"], 4096);
	assert_eq!(parsed["sabGrown"], 16384);
	assert_eq!(parsed["singleOversized"], true);

	// Aggregate commits across multiple resizable buffers must hit the memory
	// ceiling (RangeError either from PageAllocator or near-heap-limit).
	let out_oom = h.run(
		"r_rab_oom",
		"const held = []; for (let i = 0; i < 8; i++) { held.push(new ArrayBuffer(10 * 1024 * 1024, \
		 { maxByteLength: 10 * 1024 * 1024 })); }",
	);
	assert_err(&out_oom, |e| e.name.as_deref() == Some("RangeError"));
}

#[test]
fn webassembly_runs_and_memory_is_bounded_by_page_allocator() {
	let mut h = TestHarness::new(16);
	// Minimal Wasm module exporting `(func (export "add") (param i32 i32)
	// (result i32) local.get 0 local.get 1 i32.add)`.
	let code = r"
		const bytes = new Uint8Array([
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
			0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
			0x03, 0x02, 0x01, 0x00,
			0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
			0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
		]);
		const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes));
		const sum = inst.exports.add(19, 23);

		const mem = new WebAssembly.Memory({ initial: 1, maximum: 4 });
		mem.grow(1);
		const memBytes = mem.buffer.byteLength;

		__omp_set_final_expr__(JSON.stringify({ sum, memBytes }));
	";
	let out = h.run("r_wasm_ok", code);
	assert_ok(&out);
	let parsed: serde_json::Value = serde_json::from_str(text_output(&out).trim()).unwrap();
	assert_eq!(parsed["sum"], 42);
	assert_eq!(parsed["memBytes"], 2 * 65536);

	// 1024 pages = 64 MiB exceeds the 16 MiB isolate budget and must fail with
	// RangeError.
	let out_oom = h.run("r_wasm_oom", "new WebAssembly.Memory({ initial: 1024 });");
	assert_err(&out_oom, |e| e.name.as_deref() == Some("RangeError"));
}

#[test]
fn async_wasm_compile_and_finalization_registry_run_via_foreground_queue() {
	let mut h = TestHarness::new(32);

	// 1. Async WebAssembly.compile and WebAssembly.instantiate resolve via the
	//    per-isolate foreground task queue posted by V8's background pool.
	let async_wasm = r"
		(async () => {
			const bytes = new Uint8Array([
				0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
				0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
				0x03, 0x02, 0x01, 0x00,
				0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
				0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
			]);
			const mod = await WebAssembly.compile(bytes);
			const inst1 = await WebAssembly.instantiate(mod);
			const { instance: inst2 } = await WebAssembly.instantiate(bytes);
			return JSON.stringify({
				a: inst1.exports.add(20, 22),
				b: inst2.exports.add(10, 5),
			});
		})()
	";
	let out_wasm = h.run("r_async_wasm", async_wasm);
	assert_ok(&out_wasm);
	let parsed: serde_json::Value = serde_json::from_str(text_output(&out_wasm).trim()).unwrap();
	assert_eq!(parsed["a"], 42);
	assert_eq!(parsed["b"], 15);

	// 2. FinalizationRegistry schedules a foreground cleanup task on GC; pumping
	//    the foreground task queue invokes the registered cleanup callback.
	let out_reg = h.run(
		"r_fr_reg",
		r#"
		globalThis.__finalized = [];
		globalThis.__fr = new FinalizationRegistry(tag => { globalThis.__finalized.push(tag); });
		(() => {
			let obj = { payload: "x".repeat(1024) };
			globalThis.__fr.register(obj, "collected-token");
		})();
		"#,
	);
	assert_ok(&out_reg);

	h.rt.force_gc();

	let out_check = h.run("r_fr_check", "JSON.stringify(globalThis.__finalized)");
	assert_ok(&out_check);
	let finalized: Vec<String> = serde_json::from_str(text_output(&out_check).trim()).unwrap();
	assert_eq!(finalized, vec!["collected-token"]);
}

#[test]
fn web_globals_crypto_url_structured_clone_and_abort_work() {
	let mut h = TestHarness::new(32);
	let code = r#"
		(async () => {
			// queueMicrotask
			let mtRan = false;
			queueMicrotask(() => { mtRan = true; });
			await Promise.resolve();

			// structuredClone (nested + cyclic + uncloneable rejection)
			const orig = { a: 1, m: new Map([["k", [1, 2]]]), s: new Set([3, 4]) };
			orig.self = orig;
			const cloned = structuredClone(orig);
			const cloneOk = cloned !== orig && cloned.self === cloned && cloned.m.get("k")[1] === 2 && cloned.s.has(4);
			let fnCloneRejected = false;
			try { structuredClone(() => {}); } catch { fnCloneRejected = true; }

			// URL + URLSearchParams
			const u = new URL("/a/b/../c?x=1&y=2#frag", "https://example.com:443/base/");
			u.searchParams.append("x", "3");
			const urlHref = u.href;
			const xAll = u.searchParams.getAll("x");

			// EventTarget + AbortController + DOMException
			const ac = new AbortController();
			let abortEvents = 0;
			ac.signal.addEventListener("abort", () => { abortEvents++; });
			ac.abort();
			let abortErrName = "";
			try { ac.signal.throwIfAborted(); } catch (e) { abortErrName = e.name; }

			// performance.now()
			const t0 = performance.now();
			const t1 = performance.now();

			// crypto: randomUUID, getRandomValues, subtle.digest("SHA-256")
			const uuid = crypto.randomUUID();
			const rand = crypto.getRandomValues(new Uint8Array(16));
			const randNonZero = rand.some(b => b !== 0);
			let quotaRejected = false;
			try { crypto.getRandomValues(new Uint8Array(70000)); } catch { quotaRejected = true; }
			const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc"));
			const sha256Hex = Array.from(new Uint8Array(hashBuf), b => b.toString(16).padStart(2, "0")).join("");

			return JSON.stringify({
				mtRan,
				cloneOk,
				fnCloneRejected,
				urlHref,
				xAll,
				abortEvents,
				abortErrName,
				perfOk: typeof t0 === "number" && t1 >= t0,
				uuidOk: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid),
				randNonZero,
				quotaRejected,
				sha256Hex,
			});
		})()
	"#;
	let out = h.run("r_web_globals", code);
	assert_ok(&out);
	let parsed: serde_json::Value = serde_json::from_str(text_output(&out).trim()).unwrap();
	assert_eq!(parsed["mtRan"], true);
	assert_eq!(parsed["cloneOk"], true);
	assert_eq!(parsed["fnCloneRejected"], true);
	assert_eq!(parsed["urlHref"], "https://example.com/a/c?x=1&y=2&x=3#frag");
	assert_eq!(parsed["xAll"], serde_json::json!(["1", "3"]));
	assert_eq!(parsed["abortEvents"], 1);
	assert_eq!(parsed["abortErrName"], "AbortError");
	assert_eq!(parsed["perfOk"], true);
	assert_eq!(parsed["uuidOk"], true);
	assert_eq!(parsed["randNonZero"], true);
	assert_eq!(parsed["quotaRejected"], true);
	assert_eq!(
		parsed["sha256Hex"],
		"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
	);
}

#[test]
fn timers_run_during_cell_and_are_cancelled_after_eval_completes() {
	let mut h = TestHarness::new(32);

	// 1. setTimeout/clearTimeout/setInterval work inside an async cell, and a
	//    dangling setInterval + unawaited setTimeout do NOT block completion.
	let cell1 = r"
		(async () => {
			globalThis.__ticks = 0;
			globalThis.__leaked = 0;
			const cancelled = setTimeout(() => { globalThis.__leaked += 100; }, 1);
			clearTimeout(cancelled);

			// Leftover interval and unawaited timeout: must be cancelled when cell1 completes.
			setInterval(() => { globalThis.__ticks++; }, 5);
			setTimeout(() => { globalThis.__leaked += 1; }, 20);

			const val = await new Promise(resolve => setTimeout(v => resolve(v), 18, 42));
			return JSON.stringify({ val, ticksAtEnd: globalThis.__ticks });
		})()
	";
	let out1 = h.run("r_timers_1", cell1);
	assert_ok(&out1);
	let p1: serde_json::Value = serde_json::from_str(text_output(&out1).trim()).unwrap();
	assert_eq!(p1["val"], 42);
	let ticks_at_end = p1["ticksAtEnd"].as_u64().unwrap();
	assert!(ticks_at_end >= 1, "expected interval to tick during cell, got {ticks_at_end}");

	// 2. Sleep past the cancelled timers' deadlines and run a second cell:
	//    neither the leftover setInterval nor the unawaited setTimeout may fire.
	std::thread::sleep(Duration::from_millis(35));
	let out2 = h.run(
		"r_timers_2",
		"JSON.stringify({ ticks: globalThis.__ticks, leaked: globalThis.__leaked })",
	);
	assert_ok(&out2);
	let p2: serde_json::Value = serde_json::from_str(text_output(&out2).trim()).unwrap();
	assert_eq!(p2["ticks"], ticks_at_end, "leftover setInterval must be cancelled after cell");
	assert_eq!(p2["leaked"], 0, "leftover setTimeout must be cancelled after cell");
}

#[test]
fn tier1_and_tier2_web_apis_crypto_streams_compression_and_transfer_work() {
	let mut h = TestHarness::new(32);
	let code = r#"
		(async () => {
			// 1. structuredClone transfer + DataCloneError
			const srcBuf = new Uint8Array([10, 20, 30, 40]).buffer;
			const moved = structuredClone({ buf: srcBuf }, { transfer: [srcBuf] });
			const transferOk = srcBuf.byteLength === 0 && new Uint8Array(moved.buf)[2] === 30;
			let dataCloneErr = "";
			try { structuredClone(() => {}); } catch (e) { dataCloneErr = e.name; }

			// 2. crypto.subtle SHA-1/SHA-384/SHA-512 + HMAC sign/verify
			const toHex = ab => Array.from(new Uint8Array(ab), b => b.toString(16).padStart(2, "0")).join("");
			const abc = new TextEncoder().encode("abc");
			const sha1Hex = toHex(await crypto.subtle.digest("SHA-1", abc));
			const sha384Len = (await crypto.subtle.digest("SHA-384", abc)).byteLength;
			const sha512Len = (await crypto.subtle.digest("SHA-512", abc)).byteLength;
			const hmacKey = await crypto.subtle.importKey(
				"raw",
				new TextEncoder().encode("key"),
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign", "verify"],
			);
			const msg = new TextEncoder().encode("The quick brown fox jumps over the lazy dog");
			const sig = await crypto.subtle.sign("HMAC", hmacKey, msg);
			const hmacHex = toHex(sig);
			const hmacVerified = await crypto.subtle.verify("HMAC", hmacKey, sig, msg);

			// 3. AbortSignal.any
			const c1 = new AbortController();
			const c2 = new AbortController();
			const anySig = AbortSignal.any([c1.signal, c2.signal]);
			c2.abort("boom");
			const anyAborted = anySig.aborted && anySig.reason === "boom";

			// 4. Streaming UTF-8 + UTF-16LE + latin1 TextDecoder
			const emoji = new TextEncoder().encode("😀");
			const td = new TextDecoder("utf-8");
			const streamedEmoji = td.decode(emoji.subarray(0, 2), { stream: true }) + td.decode(emoji.subarray(2));
			const utf16Text = new TextDecoder("utf-16le").decode(new Uint8Array([0x41, 0x00, 0x42, 0x00]));
			const latin1Text = new TextDecoder("latin1").decode(new Uint8Array([0xe9]));

			// 5. Global Buffer + Blob/File/Headers/FormData
			const bufHex = Buffer.from("hello").toString("hex");
			const blob = new Blob(["hi ", Buffer.from("there")], { type: "text/plain" });
			const blobText = await blob.text();
			const file = new File(["abc"], "demo.txt", { type: "text/plain" });
			const headers = new Headers({ "X-Test": "one" });
			headers.append("x-test", "two");
			const fd = new FormData();
			fd.append("name", "omp");
			fd.append("doc", file);

			// 6. Web Streams + CompressionStream / DecompressionStream
			const payload = "hello compressed world! ".repeat(200);
			const compressedStream = new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip"));
			const decompressedStream = compressedStream.pipeThrough(new DecompressionStream("gzip"));
			const outChunks = [];
			for await (const chunk of decompressedStream) outChunks.push(chunk);
			const roundtripOk = Buffer.concat(outChunks).toString("utf8") === payload;

			return JSON.stringify({
				transferOk,
				dataCloneErr,
				sha1Hex,
				sha384Len,
				sha512Len,
				hmacHex,
				hmacVerified,
				anyAborted,
				streamedEmoji,
				utf16Text,
				latin1Text,
				bufHex,
				blobText,
				fileName: file.name,
				headerVal: headers.get("x-test"),
				fdName: fd.get("name"),
				roundtripOk,
			});
		})()
	"#;
	let out = h.run("r_tier1_2", code);
	assert_ok(&out);
	let p: serde_json::Value = serde_json::from_str(text_output(&out).trim()).unwrap();
	assert_eq!(p["transferOk"], true);
	assert_eq!(p["dataCloneErr"], "DataCloneError");
	assert_eq!(p["sha1Hex"], "a9993e364706816aba3e25717850c26c9cd0d89d");
	assert_eq!(p["sha384Len"], 48);
	assert_eq!(p["sha512Len"], 64);
	// RFC 4231 / standard HMAC-SHA256 vector for ("key", "The quick brown
	// fox...")
	assert_eq!(p["hmacHex"], "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
	assert_eq!(p["hmacVerified"], true);
	assert_eq!(p["anyAborted"], true);
	assert_eq!(p["streamedEmoji"], "😀");
	assert_eq!(p["utf16Text"], "AB");
	assert_eq!(p["latin1Text"], "\u{00e9}");
	assert_eq!(p["bufHex"], "68656c6c6f");
	assert_eq!(p["blobText"], "hi there");
	assert_eq!(p["fileName"], "demo.txt");
	assert_eq!(p["headerVal"], "one, two");
	assert_eq!(p["fdName"], "omp");
	assert_eq!(p["roundtripOk"], true);
}
