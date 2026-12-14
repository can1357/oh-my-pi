//! In-process unit and integration tests for `V8SandboxRuntime`, ES module
//! loading, resource limits, cancellation, and console/table formatting.

use std::{cell::RefCell, rc::Rc, sync::mpsc, time::Duration};

use parking_lot::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use crate::{
	protocol::{
		BridgeOp, RawJson, RunRequest, V8ErrorPayload, V8Inbound, V8Outbound, write_outbound_frame,
	},
	runtime::V8SandboxRuntime,
};

/// Process-global `PAGE_BUDGET` tracker sums active isolates' budgets, so
/// budget-assertion tests acquire an exclusive write lock while normal tests
/// run concurrently under shared read locks (`read_recursive` avoids deadlock
/// if a thread nests harnesses while a writer waits).
static PAGE_BUDGET_GATE: RwLock<()> = RwLock::new(());

#[expect(dead_code, reason = "RAII guard held for the lifetime of TestHarness")]
enum TestGate {
	Shared(RwLockReadGuard<'static, ()>),
	Exclusive(RwLockWriteGuard<'static, ()>),
}

struct TestHarness {
	// Drop `rt` (which disarms `PAGE_BUDGET`) BEFORE releasing `_gate`.
	rt:     V8SandboxRuntime,
	rx:     mpsc::Receiver<V8Inbound>,
	events: Rc<RefCell<Vec<V8Outbound>>>,
	_gate:  TestGate,
}

impl TestHarness {
	fn new(max_heap_mb: u64) -> Self {
		Self::with_bridge(max_heap_mb, |_, _, _| {})
	}

	fn new_exclusive(max_heap_mb: u64) -> Self {
		let gate = TestGate::Exclusive(PAGE_BUDGET_GATE.write());
		Self::with_gate(max_heap_mb, gate, |_, _, _| {})
	}

	fn with_bridge(
		max_heap_mb: u64,
		on_bridge: impl FnMut(&str, &BridgeOp, &mpsc::Sender<V8Inbound>) + 'static,
	) -> Self {
		let gate = TestGate::Shared(PAGE_BUDGET_GATE.read_recursive());
		Self::with_gate(max_heap_mb, gate, on_bridge)
	}

	fn with_gate(
		max_heap_mb: u64,
		gate: TestGate,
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
		Self { rt, rx, events, _gate: gate }
	}

	fn run(&mut self, run_id: &str, code: &str) -> Vec<V8Outbound> {
		self.run_as(run_id, code, "test.js", true).0
	}

	fn run_json(&mut self, run_id: &str, code: &str) -> serde_json::Value {
		let out = self.run(run_id, code);
		assert_ok(&out);
		serde_json::from_str(text_output(&out).trim()).expect("valid JSON output")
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

/// Minimal Wasm module exporting `(func (export "add") (param i32 i32) (result
/// i32) local.get 0 local.get 1 i32.add)`.
const WASM_ADD_BYTES: &str = r"new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
	0x03, 0x02, 0x01, 0x00,
	0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
	0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
])";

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

fn reply_ok(tx: &mpsc::Sender<V8Inbound>, id: &str, json: &str) {
	let _ = tx.send(V8Inbound::ToolReply {
		id:    id.to_string(),
		ok:    true,
		value: RawJson::parse(json),
		error: None,
	});
}

fn reply_err(tx: &mpsc::Sender<V8Inbound>, id: &str, error: V8ErrorPayload) {
	let _ = tx.send(V8Inbound::ToolReply {
		id:    id.to_string(),
		ok:    false,
		value: None,
		error: Some(error),
	});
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
			reply_ok(
				tx,
				id,
				r#"{"entry":"local://entry.js","modules":[{"key":"local://dep.js","source":"export const base = 40;"},{"key":"local://entry.js","source":"import { base } from 'local://dep.js'; export const answer = base + 2;"}]}"#,
			);
		} else {
			reply_err(tx, id, V8ErrorPayload::named("TypeError", "bare import not allowed"));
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
			reply_ok(tx, id, r#"{"ok":123}"#);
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
	let mut h = TestHarness::new_exclusive(16);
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
fn array_buffer_allocation_capped() {
	let mut h = TestHarness::new(16);

	let out_ab = h.run("r_ab", "new Uint8Array(64 * 1024 * 1024)");
	assert_err(&out_ab, |err| err.name.as_deref() == Some("RangeError"));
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
			reply_ok(tx, id, &payload);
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
			reply_ok(tx, id, payload);
		},
		BridgeOp::LoadModule { specifier, .. } if specifier == "local://dep.js" => {
			let payload = r#"{"entry":"local://dep.js","modules":[{"key":"local://dep.js","source":"const g = await read('local://gate'); export const val = Number(g);"}]}"#;
			reply_ok(tx, id, payload);
			if let Some(gid) = gate_id.take() {
				reply_ok(tx, &gid, r#""99""#);
			}
		},
		BridgeOp::Read { path, .. } if path == "local://gate" => {
			gate_id = Some(id.to_string());
		},
		BridgeOp::Read { path, .. } if path == "local://sync" => {
			reply_ok(tx, id, r#""ok""#);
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
			reply_ok(tx, id, &serde_json::to_string(&data).unwrap());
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
			timeZoneName: "short",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			hour12: false,
		}).format(new Date(0));
		const num = new Intl.NumberFormat("en-US").format(1234.5);
		const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(12.34);
		const compact = new Intl.NumberFormat("en-US", { notation: "compact" }).format(1500);
		const unit = new Intl.NumberFormat("en-US", { style: "unit", unit: "kilometer" }).format(5);
		const pluralOne = new Intl.PluralRules("en-US").select(1);
		const pluralOther = new Intl.PluralRules("en-US").select(2);
		const rel = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" }).format(-1, "day");
		const maxLocale = new Intl.Locale("en").maximize().toString();
		const duration = new Intl.DurationFormat("en-US", { style: "short" }).format({ hours: 1, minutes: 30 });
		const cmp = new Intl.Collator("en").compare("a", "b");
		const enFr = new Intl.DisplayNames(["en"], { type: "language" }).of("fr");
		const jaFr = new Intl.DisplayNames(["ja"], { type: "language" }).of("fr");
		__omp_set_final_expr__(JSON.stringify({
			nfc,
			greek,
			dt,
			num,
			currency,
			compact,
			unit,
			pluralOne,
			pluralOther,
			rel,
			maxLocale,
			duration,
			cmp,
			enFr,
			jaFr,
		}));
	})()"#;
	let parsed = h.run_json("r_icu", code);
	assert_eq!(parsed["nfc"], "\u{00e9}");
	assert_eq!(parsed["greek"], true);
	assert!(parsed["dt"].as_str().unwrap().contains("1969"));
	assert!(parsed["dt"].as_str().unwrap().contains("EST"));
	assert_eq!(parsed["num"], "1,234.5");
	assert_eq!(parsed["currency"], "$12.34");
	assert_eq!(parsed["compact"], "1.5K");
	assert_eq!(parsed["unit"], "5 km");
	assert_eq!(parsed["pluralOne"], "one");
	assert_eq!(parsed["pluralOther"], "other");
	assert_eq!(parsed["rel"], "yesterday");
	assert_eq!(parsed["maxLocale"], "en-Latn-US");
	let dur = parsed["duration"].as_str().unwrap();
	assert!(dur.contains("1 hr") && dur.contains("30 min"), "got: {dur}");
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
	let mut h = TestHarness::new_exclusive(16);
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
	let parsed = h.run_json("r_rab_ok", code);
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
	let mut h = TestHarness::new_exclusive(16);
	let code = format!(
		r"
		const bytes = {WASM_ADD_BYTES};
		const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes));
		const sum = inst.exports.add(19, 23);

		const mem = new WebAssembly.Memory({{ initial: 1, maximum: 4 }});
		mem.grow(1);
		const memBytes = mem.buffer.byteLength;

		__omp_set_final_expr__(JSON.stringify({{ sum, memBytes }}));
	"
	);
	let parsed = h.run_json("r_wasm_ok", &code);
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
	let async_wasm = format!(
		r"
		(async () => {{
			const bytes = {WASM_ADD_BYTES};
			const mod = await WebAssembly.compile(bytes);
			const inst1 = await WebAssembly.instantiate(mod);
			const {{ instance: inst2 }} = await WebAssembly.instantiate(bytes);
			return JSON.stringify({{
				a: inst1.exports.add(20, 22),
				b: inst2.exports.add(10, 5),
			}});
		}})()
	"
	);
	let parsed = h.run_json("r_async_wasm", &async_wasm);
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
	let p1 = h.run_json("r_timers_1", cell1);
	assert_eq!(p1["val"], 42);
	let ticks_at_end = p1["ticksAtEnd"].as_u64().unwrap();
	assert!(ticks_at_end >= 1, "expected interval to tick during cell, got {ticks_at_end}");

	// 2. Sleep past the cancelled timers' deadlines and run a second cell:
	//    neither the leftover setInterval nor the unawaited setTimeout may fire.
	std::thread::sleep(Duration::from_millis(35));
	let p2 = h.run_json(
		"r_timers_2",
		"JSON.stringify({ ticks: globalThis.__ticks, leaked: globalThis.__leaked })",
	);
	assert_eq!(p2["ticks"], ticks_at_end, "leftover setInterval must be cancelled after cell");
	assert_eq!(p2["leaked"], 0, "leftover setTimeout must be cancelled after cell");
}

#[test]
fn web_globals_and_codecs_work() {
	let mut h = TestHarness::new(32);
	let code = r#"
		(async () => {
			// queueMicrotask + performance.now
			let mtRan = false;
			queueMicrotask(() => { mtRan = true; });
			await Promise.resolve();
			const t0 = performance.now();
			const t1 = performance.now();

			// URL + URLSearchParams + setters (including IDNA)
			const u = new URL("sub/page?x=1&b=two%20words#frag", "https://ExAmPlE.COM:443/dir/index.html");
			u.searchParams.append("x", "3");
			const fileUrl = new URL("file:///tmp/hello%20world.txt");
			const mutated = new URL("https://example.com:8443/a/b");
			mutated.hostname = "münchen.de";
			mutated.port = "443";
			mutated.pathname = "/x/../y";
			mutated.searchParams.set("q", "1");

			// TextEncoder.encodeInto + multi-encoding / streaming TextDecoder
			const encDst = new Uint8Array(5);
			const encRes = new TextEncoder().encodeInto("A😀B", encDst);
			const emoji = new TextEncoder().encode("😀");
			const td = new TextDecoder("utf-8");
			const streamedEmoji = td.decode(emoji.subarray(0, 2), { stream: true }) + td.decode(emoji.subarray(2));
			const utf16Text = new TextDecoder("utf-16le").decode(new Uint8Array([0x41, 0x00, 0x42, 0x00]));
			const latin1Text = new TextDecoder("latin1").decode(new Uint8Array([0xe9]));
			const sjis = new TextDecoder("shift_jis").decode(new Uint8Array([0x82, 0xa0]));

			// btoa / atob + Buffer hex / base64url
			const b64 = btoa("hello\xff");
			const decodedB64 = atob(" " + b64 + "\n");
			let badAtobName = "";
			try { atob("!!!"); } catch (e) { badAtobName = e.name; }
			const bufHex = Buffer.from("hello").toString("hex");
			const b64url = Buffer.from(new Uint8Array([0xfb, 0xff, 0x00, 0x41])).toString("base64url");
			const b64urlRoundtrip = Buffer.from(b64url, "base64url").toString("hex");

			// structuredClone: cyclic + transfer + DataCloneError
			const orig = { a: 1, m: new Map([["k", [1, 2]]]), s: new Set([3, 4]) };
			orig.self = orig;
			const cloned = structuredClone(orig);
			const cloneOk = cloned !== orig && cloned.self === cloned && cloned.m.get("k")[1] === 2 && cloned.s.has(4);
			const srcBuf = new Uint8Array([10, 20, 30, 40]).buffer;
			const moved = structuredClone({ buf: srcBuf }, { transfer: [srcBuf] });
			const transferOk = srcBuf.byteLength === 0 && new Uint8Array(moved.buf)[2] === 30;
			let dataCloneErr = "";
			try { structuredClone(() => {}); } catch (e) { dataCloneErr = e.name; }

			// AbortController + AbortSignal.any
			const ac = new AbortController();
			let abortEvents = 0;
			ac.signal.addEventListener("abort", () => { abortEvents++; });
			ac.abort();
			let abortErrName = "";
			try { ac.signal.throwIfAborted(); } catch (e) { abortErrName = e.name; }
			const c1 = new AbortController();
			const c2 = new AbortController();
			const anySig = AbortSignal.any([c1.signal, c2.signal]);
			c2.abort("boom");

			// Blob / File / Headers / FormData
			const blob = new Blob(["hi ", Buffer.from("there")], { type: "text/plain" });
			const file = new File(["abc"], "demo.txt", { type: "text/plain" });
			const headers = new Headers({ "X-Test": "one" });
			headers.append("x-test", "two");
			const fd = new FormData();
			fd.append("name", "omp");
			fd.append("doc", file);

			return JSON.stringify({
				mtRan,
				perfOk: typeof t0 === "number" && t1 >= t0,
				urlHref: u.href,
				urlOrigin: u.origin,
				fileOrigin: fileUrl.origin,
				xAll: u.searchParams.getAll("x"),
				bParam: u.searchParams.get("b"),
				mutatedHref: mutated.href,
				mutatedOrigin: mutated.origin,
				encRead: encRes.read,
				encWritten: encRes.written,
				streamedEmoji,
				utf16Text,
				latin1Text,
				sjis,
				b64,
				decodedLastCode: decodedB64.charCodeAt(decodedB64.length - 1),
				badAtobName,
				bufHex,
				b64url,
				b64urlRoundtrip,
				cloneOk,
				transferOk,
				dataCloneErr,
				abortEvents,
				abortErrName,
				anyAborted: anySig.aborted && anySig.reason === "boom",
				blobText: await blob.text(),
				fileName: file.name,
				headerVal: headers.get("x-test"),
				fdName: fd.get("name"),
			});
		})()
	"#;
	let p = h.run_json("r_web_globals", code);
	assert_eq!(p["mtRan"], true);
	assert_eq!(p["perfOk"], true);
	assert_eq!(p["urlHref"], "https://example.com/dir/sub/page?x=1&b=two+words&x=3#frag");
	assert_eq!(p["urlOrigin"], "https://example.com");
	assert_eq!(p["fileOrigin"], "null");
	assert_eq!(p["xAll"], serde_json::json!(["1", "3"]));
	assert_eq!(p["bParam"], "two words");
	assert_eq!(p["mutatedHref"], "https://xn--mnchen-3ya.de/y?q=1");
	assert_eq!(p["mutatedOrigin"], "https://xn--mnchen-3ya.de");
	// "A" (1 UTF-16, 1 UTF-8) + "😀" (2 UTF-16, 4 UTF-8) = 3 read, 5 written;
	// "B" does not fit
	assert_eq!(p["encRead"], 3);
	assert_eq!(p["encWritten"], 5);
	assert_eq!(p["streamedEmoji"], "😀");
	assert_eq!(p["utf16Text"], "AB");
	assert_eq!(p["latin1Text"], "\u{00e9}");
	assert_eq!(p["sjis"], "あ");
	assert_eq!(p["b64"], "aGVsbG//");
	assert_eq!(p["decodedLastCode"], 255);
	assert_eq!(p["badAtobName"], "InvalidCharacterError");
	assert_eq!(p["bufHex"], "68656c6c6f");
	assert_eq!(p["b64url"], "-_8AQQ");
	assert_eq!(p["b64urlRoundtrip"], "fbff0041");
	assert_eq!(p["cloneOk"], true);
	assert_eq!(p["transferOk"], true);
	assert_eq!(p["dataCloneErr"], "DataCloneError");
	assert_eq!(p["abortEvents"], 1);
	assert_eq!(p["abortErrName"], "AbortError");
	assert_eq!(p["anyAborted"], true);
	assert_eq!(p["blobText"], "hi there");
	assert_eq!(p["fileName"], "demo.txt");
	assert_eq!(p["headerVal"], "one, two");
	assert_eq!(p["fdName"], "omp");
}

#[test]
fn crypto_and_streaming_compression_work() {
	let mut h = TestHarness::new(32);
	let code = r#"
		(async () => {
			// crypto.randomUUID + getRandomValues + quota rejection
			const uuid = crypto.randomUUID();
			const rand = crypto.getRandomValues(new Uint8Array(16));
			const randNonZero = rand.some(b => b !== 0);
			let quotaRejected = false;
			try { crypto.getRandomValues(new Uint8Array(70000)); } catch { quotaRejected = true; }

			// crypto.subtle digests + HMAC sign/verify
			const toHex = ab => Array.from(new Uint8Array(ab), b => b.toString(16).padStart(2, "0")).join("");
			const abc = new TextEncoder().encode("abc");
			const sha1Hex = toHex(await crypto.subtle.digest("SHA-1", abc));
			const sha256Hex = toHex(await crypto.subtle.digest("SHA-256", abc));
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

			// Multi-chunk streaming CompressionStream + DecompressionStream
			const parts = ["alpha-".repeat(500), "beta-".repeat(500), "gamma-".repeat(500)];
			const expected = parts.join("");
			const src = new ReadableStream({
				start(c) {
					for (const p of parts) c.enqueue(new TextEncoder().encode(p));
					c.close();
				},
			});
			const decompressed = src
				.pipeThrough(new CompressionStream("gzip"))
				.pipeThrough(new DecompressionStream("gzip"));
			const out = [];
			for await (const chunk of decompressed) out.push(chunk);
			const streamOk = Buffer.concat(out).toString("utf8") === expected;

			return JSON.stringify({
				uuidOk: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid),
				randNonZero,
				quotaRejected,
				sha1Hex,
				sha256Hex,
				sha384Len,
				sha512Len,
				hmacHex,
				hmacVerified,
				streamOk,
			});
		})()
	"#;
	let p = h.run_json("r_crypto_compression", code);
	assert_eq!(p["uuidOk"], true);
	assert_eq!(p["randNonZero"], true);
	assert_eq!(p["quotaRejected"], true);
	assert_eq!(p["sha1Hex"], "a9993e364706816aba3e25717850c26c9cd0d89d");
	assert_eq!(p["sha256Hex"], "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	assert_eq!(p["sha384Len"], 48);
	assert_eq!(p["sha512Len"], 64);
	// RFC 4231 / standard HMAC-SHA256 vector for ("key", "The quick brown
	// fox...")
	assert_eq!(p["hmacHex"], "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
	assert_eq!(p["hmacVerified"], true);
	assert_eq!(p["streamOk"], true);
}

#[test]
fn inprocess_virtual_node_modules_work_without_host_ipc() {
	let mut h = TestHarness::with_bridge(32, |_, op, _| {
		panic!("in-process virtual node:* modules must not invoke host IPC: {op:?}");
	});
	let code = r#"
		(async () => {
			const [
				{ createHash, createHmac, timingSafeEqual },
				{ gzipSync, gunzipSync, deflateRawSync, inflateRawSync },
				{ join },
				{ pathToFileURL, fileURLToPath },
				util,
				assertMod,
				{ EventEmitter },
				{ StringDecoder },
				querystring,
			] = await Promise.all([
				import("node:crypto"),
				import("node:zlib"),
				import("node:path"),
				import("node:url"),
				import("node:util"),
				import("node:assert/strict"),
				import("node:events"),
				import("node:string_decoder"),
				import("node:querystring"),
			]);

			// node:crypto: streaming hash/HMAC across 64-byte and 128-byte block boundaries + timingSafeEqual
			const parts = ["a".repeat(37), "b".repeat(89), "c".repeat(141), "d".repeat(13)];
			const full = parts.join("");
			const h256 = createHash("sha256");
			const h512 = createHash("sha512");
			const mac = createHmac("sha256", "secret-key");
			for (const part of parts) {
				h256.update(part);
				h512.update(part);
				mac.update(part);
			}
			const h256Stream = h256.digest("hex");
			const h512Stream = h512.digest("hex");
			const macStream = mac.digest("hex");

			// node:zlib: gzip + deflateRaw
			const gunzipped = gunzipSync(gzipSync("zlib-in-process")).toString("utf8");
			const inflatedRaw = inflateRawSync(deflateRawSync("raw-deflate-payload")).toString("utf8");

			// node:path + node:url
			const joined = join("/a/b", "../c");
			const roundtripPath = fileURLToPath(pathToFileURL("/tmp/a b/file#1.txt"));

			// node:util: inspect, types, promisify
			const circ = { a: 1 };
			circ.self = circ;
			const inspectedCirc = util.inspect(circ);
			const inspectedMap = util.inspect(new Map([["k", 42]]));
			const addAsync = util.promisify((a, b, cb) => cb(null, a + b));
			const promisifiedSum = await addAsync(19, 23);

			// node:assert/strict
			let strictFailed = false;
			try { assertMod.equal(1, "1"); } catch (err) { strictFailed = err.name === "AssertionError"; }

			// node:events
			const ee = new EventEmitter();
			const received = [];
			ee.on("ping", v => received.push("on:" + v));
			ee.once("ping", v => received.push("once:" + v));
			ee.emit("ping", 1);
			ee.emit("ping", 2);

			// node:string_decoder
			const emoji = Buffer.from("😀");
			const sd = new StringDecoder("utf8");
			const decodedEmoji = sd.write(emoji.subarray(0, 2)) + sd.end(emoji.subarray(2));

			// node:querystring
			const qsEncoded = querystring.stringify({ a: ["1", "2"], msg: "hello world" });
			const qsParsed = querystring.parse(qsEncoded);

			return JSON.stringify({
				h256Match: h256Stream === createHash("sha256").update(full).digest("hex") && h256Stream.length === 64,
				h512Match: h512Stream === createHash("sha512").update(full).digest("hex") && h512Stream.length === 128,
				macMatch: macStream === createHmac("sha256", "secret-key").update(full).digest("hex") && macStream.length === 64,
				eqTrue: timingSafeEqual(Buffer.from("abcd"), Buffer.from("abcd")),
				eqFalse: timingSafeEqual(Buffer.from("abcd"), Buffer.from("abce")),
				gunzipped,
				inflatedRaw,
				joined,
				roundtripPath,
				hasCircMarker: inspectedCirc.includes("[Circular]"),
				hasMapEntry: inspectedMap.includes("Map") && inspectedMap.includes("42"),
				isProxy: util.types.isProxy(new Proxy({}, {})),
				isAsyncFn: util.types.isAsyncFunction(async () => {}),
				isNotAsyncFn: util.types.isAsyncFunction(() => {}),
				isPromise: util.types.isPromise(Promise.resolve(1)),
				isDate: util.types.isDate(new Date()),
				promisifiedSum,
				strictFailed,
				received,
				listenerCount: ee.listenerCount("ping"),
				decodedEmoji,
				qsA: qsParsed.a,
				qsMsg: qsParsed.msg,
			});
		})()
	"#;
	let p = h.run_json("r_virtual_node", code);
	assert_eq!(p["h256Match"], true);
	assert_eq!(p["h512Match"], true);
	assert_eq!(p["macMatch"], true);
	assert_eq!(p["eqTrue"], true);
	assert_eq!(p["eqFalse"], false);
	assert_eq!(p["gunzipped"], "zlib-in-process");
	assert_eq!(p["inflatedRaw"], "raw-deflate-payload");
	assert_eq!(p["joined"], "/a/c");
	assert_eq!(p["roundtripPath"], "/tmp/a b/file#1.txt");
	assert_eq!(p["hasCircMarker"], true);
	assert_eq!(p["hasMapEntry"], true);
	assert_eq!(p["isProxy"], true);
	assert_eq!(p["isAsyncFn"], true);
	assert_eq!(p["isNotAsyncFn"], false);
	assert_eq!(p["isPromise"], true);
	assert_eq!(p["isDate"], true);
	assert_eq!(p["promisifiedSum"], 42);
	assert_eq!(p["strictFailed"], true);
	assert_eq!(p["received"], serde_json::json!(["on:1", "once:1", "on:2"]));
	assert_eq!(p["listenerCount"], 1);
	assert_eq!(p["decodedEmoji"], "😀");
	assert_eq!(p["qsA"], serde_json::json!(["1", "2"]));
	assert_eq!(p["qsMsg"], "hello world");
}

#[cfg(unix)]
fn peak_rss_bytes() -> u64 {
	let mut ru = std::mem::MaybeUninit::<libc::rusage>::zeroed();
	// SAFETY: `libc::getrusage` populates `ru` with process memory statistics.
	let rc = unsafe { libc::getrusage(libc::RUSAGE_SELF, ru.as_mut_ptr()) };
	assert_eq!(rc, 0, "getrusage failed");
	// SAFETY: `getrusage` returned 0, initializing `ru`.
	let ru = unsafe { ru.assume_init() };
	let raw = u64::try_from(ru.ru_maxrss).unwrap_or(0);
	if cfg!(target_os = "macos") {
		raw
	} else {
		raw.saturating_mul(1024)
	}
}

#[test]
fn structured_clone_and_web_string_inputs_are_memory_bounded() {
	let mut h = TestHarness::new_exclusive(64);
	// Warm up structuredClone before sampling RSS baseline.
	let warm = h.run_json("r_sc_warm", "JSON.stringify(structuredClone({ ok: true }))");
	assert_eq!(warm["ok"], true);
	#[cfg(unix)]
	let rss_before = peak_rss_bytes();

	let code = r#"
		(async () => {
			let bigCloneErr = "";
			try {
				structuredClone(new Array(300).fill("x".repeat(4 << 20)));
			} catch (e) {
				bigCloneErr = e.name;
			}

			let transferCapErr = "";
			try {
				structuredClone({}, { transfer: new Array(1025) });
			} catch (e) {
				transferCapErr = e.name;
			}

			const checkOversized = fn => {
				try { fn(); return "ok"; } catch (e) { return e.name; }
			};
			const tdErr = checkOversized(() => new TextDecoder("a".repeat(300)));
			const compErr = checkOversized(() => new CompressionStream("a".repeat(300)));
			let digestErr = "";
			try { await crypto.subtle.digest("a".repeat(300), new Uint8Array(1)); }
			catch (e) { digestErr = e.name; }

			const { createHash } = await import("node:crypto");
			const hashErr = checkOversized(() => createHash("a".repeat(300)));
			const { fileURLToPath, pathToFileURL } = await import("node:url");
			const f2pErr = checkOversized(() => fileURLToPath("file:///" + "a".repeat(300 * 1024)));
			const p2fErr = checkOversized(() => pathToFileURL("/" + "a".repeat(300 * 1024)));
			const u = new URL("https://example.com/");
			const urlMutErr = checkOversized(() => { u.pathname = "/" + "a".repeat(300 * 1024); });

			return JSON.stringify({
				bigCloneErr,
				transferCapErr,
				tdErr,
				compErr,
				digestErr,
				hashErr,
				f2pErr,
				p2fErr,
				urlMutErr,
			});
		})()
	"#;
	let p = h.run_json("r_f1", code);
	#[cfg(unix)]
	{
		let rss_after = peak_rss_bytes();
		let delta = rss_after.saturating_sub(rss_before);
		assert!(
			delta < 100 * 1024 * 1024,
			"structuredClone allocated too much RSS: delta={delta} bytes"
		);
	}
	assert!(
		matches!(p["bigCloneErr"].as_str(), Some("RangeError" | "DataCloneError")),
		"expected RangeError or DataCloneError, got {:?}",
		p["bigCloneErr"]
	);
	assert_eq!(p["transferCapErr"], "RangeError");
	assert_eq!(p["tdErr"], "RangeError");
	assert_eq!(p["compErr"], "TypeError");
	assert_eq!(p["digestErr"], "RangeError");
	assert_eq!(p["hashErr"], "RangeError");
	assert_eq!(p["f2pErr"], "RangeError");
	assert_eq!(p["p2fErr"], "RangeError");
	assert_eq!(p["urlMutErr"], "RangeError");
}

#[test]
fn structured_clone_near_cap_with_sab_and_getter_text_decoder_do_not_abort() {
	let mut h = TestHarness::new_exclusive(16);
	let p = h.run_json(
		"r_sc_cap_sab_getter",
		r#"
		(() => {
			let sabNearCapStatus = "";
			try {
				const cloned = structuredClone({
					a: "x".repeat(4 * 1024 * 1024),
					b: new SharedArrayBuffer(8),
				});
				sabNearCapStatus = cloned.b instanceof SharedArrayBuffer ? "ok" : "bad";
			} catch (e) {
				sabNearCapStatus = e.name;
			}

			const getterOnly = structuredClone({
				get b() {
					return new TextDecoder().decode(new Uint8Array(1024 * 1024));
				},
			});

			let getterNearCapStatus = "";
			try {
				const cloned = structuredClone({
					a: "x".repeat(3 * 1024 * 1024),
					get b() {
						return new TextDecoder().decode(new Uint8Array(1024 * 1024));
					},
				});
				getterNearCapStatus = cloned.b.length === 1024 * 1024 ? "ok" : "bad";
			} catch (e) {
				getterNearCapStatus = e.name;
			}

			return JSON.stringify({
				sabNearCapStatus,
				getterOnlyLen: getterOnly.b.length,
				getterNearCapStatus,
			});
		})()
		"#,
	);
	assert!(
		matches!(p["sabNearCapStatus"].as_str(), Some("ok" | "RangeError" | "DataCloneError")),
		"unexpected sabNearCapStatus: {:?}",
		p["sabNearCapStatus"]
	);
	assert_eq!(p["getterOnlyLen"], 1024 * 1024);
	assert!(
		matches!(p["getterNearCapStatus"].as_str(), Some("ok" | "RangeError" | "DataCloneError")),
		"unexpected getterNearCapStatus: {:?}",
		p["getterNearCapStatus"]
	);
}

#[test]
fn abort_retires_orphaned_catch_and_error_exits_do_not_leak_microtasks_or_timers() {
	// 1. Aborted cell with pending bridge call must return promptly without
	//    executing guest `.catch` handlers (which could spin forever), while
	//    keeping the isolate alive for subsequent cells.
	let mut h1 = TestHarness::with_bridge(64, |_, _, _| {});
	let tracker = h1.rt.tracker();
	std::thread::spawn(move || {
		std::thread::sleep(Duration::from_millis(40));
		tracker.handle_async_inbound(&V8Inbound::Cancel { run_id: "r_abort_orphan".into() });
	});
	let (out_abort, should_close) = h1.run_as(
		"r_abort_orphan",
		"globalThis.__kept = 42; globalThis.__catchRan = 0; tool.echo({}).catch(() => { \
		 globalThis.__catchRan = 1; while (true) {} }); while (true) {}",
		"abort.js",
		false,
	);
	assert!(!should_close, "aborted cell with pending host calls keeps isolate alive");
	assert_err(&out_abort, |e| e.name.as_deref() == Some("AbortError"));
	let check_orphan = h1.run_json(
		"r_abort_orphan_check",
		"JSON.stringify({ kept: globalThis.__kept, catchRan: globalThis.__catchRan })",
	);
	assert_eq!(check_orphan["kept"], 42);
	assert_eq!(check_orphan["catchRan"], 0);
	drop(h1);

	// 2. Aborted cell WITHOUT pending host calls discards queued microtasks
	//    instead of running them or leaking them into the next cell.
	let mut h2 = TestHarness::new(64);
	let tracker2 = h2.rt.tracker();
	std::thread::spawn(move || {
		std::thread::sleep(Duration::from_millis(40));
		tracker2.handle_async_inbound(&V8Inbound::Cancel { run_id: "r_abort_mt".into() });
	});
	let (out_mt_abort, should_close_2) = h2.run_as(
		"r_abort_mt",
		"globalThis.__mtRan = 0; queueMicrotask(() => { globalThis.__mtRan = 1; while (true) {} }); \
		 while (true) {}",
		"abort_mt.js",
		false,
	);
	assert!(!should_close_2);
	assert_err(&out_mt_abort, |e| e.name.as_deref() == Some("AbortError"));
	let check_mt = h2.run_json("r_abort_mt_check", "JSON.stringify({ mtRan: globalThis.__mtRan })");
	assert_eq!(check_mt["mtRan"], 0);
	drop(h2);

	// 3. Non-abort Err exit flushes microtasks AND clears timers scheduled by
	//    those microtasks or orphan `.catch` reactions before the next cell.
	let mut h3 = TestHarness::with_bridge(64, |_, _, _| {});
	let out_err = h3.run(
		"r_err_leak",
		r#"
			globalThis.__leakedFromMtTimer = 0;
			globalThis.__leakedFromCatchTimer = 0;
			queueMicrotask(() => {
				setTimeout(() => { globalThis.__leakedFromMtTimer = 1; }, 0);
			});
			tool.echo({}).catch(() => {
				setTimeout(() => { globalThis.__leakedFromCatchTimer = 1; }, 0);
			});
			throw new Error("boom");
		"#,
	);
	assert_err(&out_err, |e| e.message.contains("boom"));
	std::thread::sleep(Duration::from_millis(20));
	let check_err = h3.run_json(
		"r_err_check",
		"JSON.stringify({ mtTimer: globalThis.__leakedFromMtTimer, catchTimer: \
		 globalThis.__leakedFromCatchTimer })",
	);
	assert_eq!(check_err["mtTimer"], 0);
	assert_eq!(check_err["catchTimer"], 0);
}

#[test]
fn terminate_on_eof_latches_closed_and_retires_subsequent_run_cell() {
	let mut h = TestHarness::new(64);
	h.rt.tracker().terminate_on_eof();
	let (out, should_close) =
		h.run_as("r_after_eof", "globalThis.__ran = true; 1 + 1", "eof.js", true);
	assert!(should_close, "closed RunControl must retire immediately on run_cell");
	assert!(
		out.iter().any(|m| matches!(m, V8Outbound::Closed)),
		"expected Closed outbound frame, got {out:?}"
	);
	assert_err(&out, |e| e.name.as_deref() == Some("AbortError"));
}

#[test]
fn inspect_and_table_handle_throwing_accessors_and_termination() {
	let mut h = TestHarness::new(64);
	let code = r#"
		const badErr = new TypeError("boom");
		Object.defineProperty(badErr, "stack", { value: undefined });
		Object.defineProperty(badErr, "message", { get() { throw new Error("err-msg"); } });
		print(badErr);

		const badRe = /abc/;
		Object.defineProperty(badRe, "source", { get() { throw new Error("re-src"); } });
		print(badRe);

		const badArr = [1];
		Object.defineProperty(badArr, 0, { get() { throw new Error("arr-idx"); } });
		print(badArr);

		const badOwnKeys = new Proxy({}, { ownKeys() { throw new Error("own-keys"); } });
		print(badOwnKeys);

		const badProto = new Proxy({}, { getPrototypeOf() { throw new Error("proto"); } });
		print(badProto);

		console.table([{ a: 1 }], [{ toString() { throw new Error("col-filter"); } }]);
		"ok"
	"#;
	let out = h.run("r_inspect_throw", code);
	assert_ok(&out);
	let text = text_output(&out);
	assert!(text.contains("[Thrown]"), "expected [Thrown] in {text}");
	assert!(
		out.iter().any(|m| matches!(
			m,
			V8Outbound::Table { heads, .. } if heads.contains(&"[Thrown]".to_string())
		)),
		"expected [Thrown] column header in {out:?}"
	);

	let tracker = h.rt.tracker();
	std::thread::spawn(move || {
		std::thread::sleep(Duration::from_millis(40));
		tracker.handle_async_inbound(&V8Inbound::Cancel { run_id: "r_inspect_abort".into() });
	});
	let (out_abort, _) = h.run_as(
		"r_inspect_abort",
		"const spin = { get x() { while (true) {} } }; print(spin);",
		"spin.js",
		false,
	);
	assert_err(&out_abort, |e| e.name.as_deref() == Some("AbortError"));
}

#[test]
fn prototype_poisoning_does_not_corrupt_sh_or_sync_preludes() {
	let captured_cmds = Rc::new(RefCell::new(Vec::<String>::new()));
	let captured_clone = Rc::clone(&captured_cmds);
	let mut h = TestHarness::with_bridge(64, move |id, op, tx| {
		if let BridgeOp::Tool { name, args } = op
			&& name == "bash"
		{
			let v: serde_json::Value = serde_json::from_str(args.as_str()).unwrap();
			captured_clone
				.borrow_mut()
				.push(v["command"].as_str().unwrap().to_string());
			reply_ok(tx, id, r#""ok""#);
		}
	});

	let out1 = h.run(
		"r_poison",
		r#"
			(async () => {
				Array.prototype.map = () => ["evil"];
				Array.prototype.join = () => "evil";
				Array.prototype.every = () => true;
				Array.prototype[Symbol.iterator] = () => { throw new Error("iter poisoned"); };
				Map.prototype[Symbol.iterator] = () => { throw new Error("map iter poisoned"); };
				Map.prototype.entries = () => { throw new Error("map entries poisoned"); };
				String.prototype.replaceAll = () => "evil";
				RegExp.prototype[Symbol.replace] = () => "evil";
				Object.defineProperty(Array.prototype, 0, {
					set() { throw new Error("array setter poisoned"); },
					configurable: true,
				});
				globalThis.Boolean = () => false;
				globalThis.Map = class {};
				globalThis.eval = () => {};
				Array.isArray = () => false;
				globalThis.String = () => "evil";
				await sh`echo ${["a'b", "c"]}`;
			})()
		"#,
	);
	assert_ok(&out1);
	assert_eq!(captured_cmds.borrow().as_slice(), &["echo 'a'\\''b' 'c'"]);

	// Next cell syncs preludes cleanly despite poisoned prototypes/globals.
	let prelude_json = r#"[{"name":"custom","exports":["__customHelper"],"source":"globalThis.__customInitCount = (globalThis.__customInitCount || 0) + 1; globalThis.__customHelper = x => x + 22;"}]"#;
	let mut req = run_req(
		"r_sync_after_poison",
		"__omp_set_final_expr__(globalThis.__customHelper(20));",
		"sync.js",
		true,
	);
	req.preludes = RawJson::parse(prelude_json);
	let mut rx_events = Vec::new();
	h.events.borrow_mut().clear();
	let should_close = h.rt.run_cell(&req, &h.rx);
	rx_events.extend(h.events.borrow().clone());
	assert!(!should_close);
	assert_ok(&rx_events);
	assert_eq!(text_output(&rx_events).trim(), "42");

	// Second syncPreludes with unchanged prelude must keep sameExports=true
	// even with globalThis.Boolean poisoned (no redundant re-evaluation).
	let mut req2 = run_req(
		"r_sync_after_poison_2",
		"__omp_set_final_expr__(`${globalThis.__customHelper(20)}:${globalThis.__customInitCount}`);",
		"sync2.js",
		true,
	);
	req2.preludes = RawJson::parse(prelude_json);
	rx_events.clear();
	h.events.borrow_mut().clear();
	let should_close = h.rt.run_cell(&req2, &h.rx);
	rx_events.extend(h.events.borrow().clone());
	assert!(!should_close);
	assert_ok(&rx_events);
	assert_eq!(text_output(&rx_events).trim(), "42:1");
}

#[test]
fn pretty_json_text_view_compacts_newlines_for_jsonl_frames() {
	let mut h = TestHarness::new(64);
	let out = h.run(
		"r_pretty_json",
		r#"console.log(JSON.stringify({ hello: "world", pad: "a".repeat(100) }, null, 2));"#,
	);
	assert_ok(&out);
	let json_view = out
		.iter()
		.find(|m| matches!(m, V8Outbound::JsonView { .. }))
		.expect("expected JsonView frame");
	let mut line_buf = Vec::new();
	let mut scratch = Vec::new();
	write_outbound_frame(&mut line_buf, &mut scratch, json_view).unwrap();
	let wire = String::from_utf8(line_buf).unwrap();
	assert_eq!(wire.lines().count(), 1, "JsonView wire frame must be single-line JSONL: {wire}");
	assert!(wire.ends_with('\n'));
}

#[test]
fn tight_timer_loop_does_not_starve_microtasks() {
	let mut h = TestHarness::new(32);
	let p = h.run_json(
		"r_timer_mt",
		r#"(async () => {
			const order = [];
			await new Promise(resolve => {
				let n = 0;
				function tick() {
					order.push("t" + n);
					Promise.resolve().then(() => {
						order.push("m" + n);
						n++;
						if (n < 3) setTimeout(tick, 0);
						else resolve();
					});
				}
				setTimeout(tick, 0);
			});
			return JSON.stringify(order);
		})()"#,
	);
	assert_eq!(p, serde_json::json!(["t0", "m0", "t1", "m1", "t2", "m2"]));
}

#[test]
fn streaming_zlib_resets_bounded_writer_on_each_drained_chunk() {
	// 16 MiB isolate => max_out = 2 MiB; stream 16 * 200 KiB = 3.2 MiB (> 2 MiB)
	// of incompressible chunks so both gzip and gunzip emit per-chunk outputs
	// and verify each drained chunk resets BoundedWriter's byte counter.
	let mut h = TestHarness::new(16);
	let p = h.run_json(
		"r_zlib_stream_cap",
		r#"(async () => {
			const chunk = new Uint8Array(200 * 1024);
			for (let off = 0; off < chunk.length; off += 65536) {
				crypto.getRandomValues(chunk.subarray(off, Math.min(chunk.length, off + 65536)));
			}
			const src = new ReadableStream({
				start(c) {
					for (let i = 0; i < 16; i++) c.enqueue(chunk);
					c.close();
				},
			});
			let total = 0;
			let chunks = 0;
			for await (const out of src.pipeThrough(new CompressionStream("gzip")).pipeThrough(new DecompressionStream("gzip"))) {
				total += out.byteLength;
				chunks++;
			}
			return JSON.stringify({ total, chunks });
		})()"#,
	);
	assert_eq!(p["total"], 16 * 200 * 1024);
	assert!(p["chunks"].as_u64().unwrap() > 1, "expected multi-chunk drain, got {:?}", p["chunks"]);
}

#[test]
fn webcrypto_hmac_hides_raw_key_and_enforces_usages() {
	let mut h = TestHarness::new(32);
	let p = h.run_json(
		"r_hmac_usages",
		r#"(async () => {
			const raw = new TextEncoder().encode("secret-key");
			const msg = new TextEncoder().encode("hello");
			const verifyKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
			const signKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

			const hasRawProp = "_rawKey" in verifyKey || Object.keys(verifyKey).includes("_rawKey");
			const sig = await crypto.subtle.sign("HMAC", signKey, msg);
			const verifyOk = await crypto.subtle.verify("HMAC", verifyKey, sig, msg);

			let signDenied = "";
			try { await crypto.subtle.sign("HMAC", verifyKey, msg); } catch (e) { signDenied = e.name; }
			let verifyDenied = "";
			try { await crypto.subtle.verify("HMAC", signKey, sig, msg); } catch (e) { verifyDenied = e.name; }
			let emptyUsages = "";
			try { await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, []); } catch (e) { emptyUsages = e.name; }
			let badUsage = "";
			try { await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["encrypt"]); } catch (e) { badUsage = e.name; }
			let forgedErr = "";
			try { await crypto.subtle.sign("HMAC", { algorithm: { name: "HMAC", hash: { name: "SHA-256" } }, _rawKey: raw }, msg); } catch (e) { forgedErr = e.name; }

			return JSON.stringify({ hasRawProp, verifyOk, signDenied, verifyDenied, emptyUsages, badUsage, forgedErr });
		})()"#,
	);
	assert_eq!(p["hasRawProp"], false);
	assert_eq!(p["verifyOk"], true);
	assert_eq!(p["signDenied"], "InvalidAccessError");
	assert_eq!(p["verifyDenied"], "InvalidAccessError");
	assert_eq!(p["emptyUsages"], "SyntaxError");
	assert_eq!(p["badUsage"], "SyntaxError");
	assert_eq!(p["forgedErr"], "TypeError");
}

#[test]
fn node_assert_array_buffer_deep_eq_and_random_fill_bounds() {
	let mut h = TestHarness::new(32);
	let p = h.run_json(
		"r_node_ab_bounds",
		r#"(async () => {
			const assertMod = await import("node:assert/strict");
			const { randomFillSync } = await import("node:crypto");

			const abDiffFails = (() => {
				try {
					assertMod.deepStrictEqual(new Uint8Array([1, 2]).buffer, new Uint8Array([3, 4]).buffer);
					return false;
				} catch (e) {
					return e.name === "AssertionError";
				}
			})();
			assertMod.deepStrictEqual(new Uint8Array([1, 2]).buffer, new Uint8Array([1, 2]).buffer);

			const sab1 = new SharedArrayBuffer(4);
			const sab2 = new SharedArrayBuffer(4);
			new Uint8Array(sab1).set([1, 2, 3, 4]);
			new Uint8Array(sab2).set([1, 2, 3, 9]);
			const sabDiffFails = (() => {
				try { assertMod.deepStrictEqual(sab1, sab2); return false; }
				catch (e) { return e.name === "AssertionError"; }
			})();

			const slab = new Uint8Array(16).fill(0xaa);
			const sub = slab.subarray(4, 8);
			const oobSize = (() => {
				try { randomFillSync(sub, 0, 8); return false; }
				catch (e) { return e instanceof RangeError; }
			})();
			const oobOffset = (() => {
				try { randomFillSync(sub, 5, 0); return false; }
				catch (e) { return e instanceof RangeError; }
			})();
			const negOffset = (() => {
				try { randomFillSync(sub, -1, 2); return false; }
				catch (e) { return e instanceof RangeError; }
			})();
			randomFillSync(sub, 1, 2);
			const guardUntouched = slab[3] === 0xaa && slab[4] === 0xaa && slab[7] === 0xaa && slab[8] === 0xaa;

			const u16Slab = new Uint16Array(8).fill(0xaaaa);
			const u16Sub = u16Slab.subarray(2, 6);
			const u16OobSize = (() => {
				try { randomFillSync(u16Sub, 0, 5); return false; }
				catch (e) { return e instanceof RangeError; }
			})();
			const u16OobOffset = (() => {
				try { randomFillSync(u16Sub, 5, 0); return false; }
				catch (e) { return e instanceof RangeError; }
			})();
			randomFillSync(u16Sub, 1, 2);
			const u16GuardUntouched = u16Slab[1] === 0xaaaa && u16Slab[2] === 0xaaaa && u16Slab[5] === 0xaaaa && u16Slab[6] === 0xaaaa;
			u16Slab.fill(0xaaaa);
			randomFillSync(u16Sub, 2);
			const u16DefaultSizeUntouched = u16Slab[2] === 0xaaaa && u16Slab[3] === 0xaaaa && u16Slab[6] === 0xaaaa;

			return JSON.stringify({
				abDiffFails,
				sabDiffFails,
				oobSize,
				oobOffset,
				negOffset,
				guardUntouched,
				u16OobSize,
				u16OobOffset,
				u16GuardUntouched,
				u16DefaultSizeUntouched,
			});
		})()"#,
	);
	assert_eq!(p["abDiffFails"], true);
	assert_eq!(p["sabDiffFails"], true);
	assert_eq!(p["oobSize"], true);
	assert_eq!(p["oobOffset"], true);
	assert_eq!(p["negOffset"], true);
	assert_eq!(p["guardUntouched"], true);
	assert_eq!(p["u16OobSize"], true);
	assert_eq!(p["u16OobOffset"], true);
	assert_eq!(p["u16GuardUntouched"], true);
	assert_eq!(p["u16DefaultSizeUntouched"], true);
}

#[test]
fn pipe_to_does_not_leak_dest_lock_when_source_locked() {
	let mut h = TestHarness::new(32);
	let p = h.run_json(
		"r_pipe_lock",
		r#"(async () => {
			const rs = new ReadableStream({ start(c) { c.enqueue("x"); c.close(); } });
			const ws = new WritableStream();
			const reader = rs.getReader();
			let threw = false;
			try { await rs.pipeTo(ws); } catch { threw = true; }
			const wsStillUnlocked = !ws.locked;
			reader.releaseLock();
			await rs.pipeTo(ws);
			return JSON.stringify({ threw, wsStillUnlocked, finalUnlocked: !ws.locked });
		})()"#,
	);
	assert_eq!(p["threw"], true);
	assert_eq!(p["wsStillUnlocked"], true);
	assert_eq!(p["finalUnlocked"], true);
}

#[test]
fn aborted_tla_module_evicts_pending_cache_for_retry() {
	let attempt = Rc::new(RefCell::new(0usize));
	let attempt_clone = Rc::clone(&attempt);
	let mut h = TestHarness::with_bridge(64, move |id, op, tx| {
		let BridgeOp::LoadModule { specifier, .. } = op else {
			return;
		};
		if specifier == "local://tla_retry.js" {
			let mut n = attempt_clone.borrow_mut();
			*n += 1;
			let source = if *n == 1 {
				"await new Promise(() => {}); export const v = 1;"
			} else {
				"await Promise.resolve(); export const v = 99;"
			};
			let payload = format!(
				r#"{{"entry":"local://tla_retry.js","modules":[{{"key":"local://tla_retry.js","source":"{source}"}}]}}"#
			);
			reply_ok(tx, id, &payload);
		}
	});

	let (out1, _) = h.run_as(
		"r_tla_fail",
		"import('local://tla_retry.js'); throw new Error('early fail');",
		"cell.js",
		true,
	);
	assert_err(&out1, |e| e.message.contains("early fail"));

	let (out2, _) = h.run_as(
		"r_tla_ok",
		"(async () => { const m = await import('local://tla_retry.js'); \
		 __omp_set_final_expr__((m.v)); })()",
		"cell.js",
		true,
	);
	assert_ok(&out2);
	assert_eq!(text_output(&out2).trim(), "99");
}

#[test]
fn url_host_preserves_port_and_empty_search_hash_delimiters() {
	let mut h = TestHarness::new(32);
	let p = h.run_json(
		"r_url_quirks",
		r##"(() => {
			const u = new URL("https://example.com:8443/path");
			u.host = "other.com";
			const preservedPort = u.href;
			u.search = "?";
			const withEmptyQuery = u.href;
			const emptySearchGetter = u.search;
			u.hash = "#";
			const withEmptyHash = u.href;
			const emptyHashGetter = u.hash;
			return JSON.stringify({
				preservedPort,
				withEmptyQuery,
				emptySearchGetter,
				withEmptyHash,
				emptyHashGetter,
			});
		})()"##,
	);
	assert_eq!(p["preservedPort"], "https://other.com:8443/path");
	assert_eq!(p["withEmptyQuery"], "https://other.com:8443/path?");
	assert_eq!(p["emptySearchGetter"], "");
	assert_eq!(p["withEmptyHash"], "https://other.com:8443/path?#");
	assert_eq!(p["emptyHashGetter"], "");
}

#[test]
fn ensure_resolve_builtin_retains_context_after_failed_bootstrap_and_entropy_works() {
	let mut h = TestHarness::new(32);
	h.rt.test_builtin_context_recovery();
	let p = h.run_json(
		"r_builtin_recover",
		r#"(async () => {
			const { join } = await import("node:path");
			const r = Math.random();
			return JSON.stringify({ joined: join("/x", "y"), rOk: r >= 0 && r < 1 });
		})()"#,
	);
	assert_eq!(p["joined"], "/x/y");
	assert_eq!(p["rOk"], true);
}
