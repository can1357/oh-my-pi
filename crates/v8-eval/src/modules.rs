//! Host-mediated ES module loading, linking, top-level `await` settlement, and
//! failure-path cache eviction for `import` / `import(...)` inside V8.

use crate::{
	protocol::{
		BridgeOp, ModuleBundleEntry, ModuleBundlePayload, V8ErrorPayload, parse_module_bundle,
	},
	state::{PendingBridgeKind, bridge_state, bridge_state_mut, dispatch_bridge_promise},
	v8_util::{reject_promise_with_error, script_origin, throw_type_error, v8_error_from_payload},
};

const MAX_IMPORT_SPECIFIER_BYTES: usize = 64 * 1024;
/// V8 dynamic `import()` hook: requests a closed module bundle from the host.
pub fn host_import_module_dynamically<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	_host_defined_options: v8::Local<'s, v8::Data>,
	resource_name: v8::Local<'s, v8::Value>,
	specifier: v8::Local<'s, v8::String>,
	_import_attributes: v8::Local<'s, v8::FixedArray>,
) -> Option<v8::Local<'s, v8::Promise>> {
	let resource_str = (!resource_name.is_undefined() && !resource_name.is_null())
		.then(|| resource_name.to_string(scope))
		.flatten();
	if specifier.utf8_length(scope) > MAX_IMPORT_SPECIFIER_BYTES
		|| resource_str.is_some_and(|s| s.utf8_length(scope) > MAX_IMPORT_SPECIFIER_BYTES)
	{
		return reject_promise_with_error(
			scope,
			&V8ErrorPayload::named(
				"RangeError",
				"import() specifier exceeds 64 KiB V8 protocol limit",
			),
		);
	}

	let specifier_str = specifier.to_rust_string_lossy(scope);
	let raw_referrer = resource_str.map_or_default(|s| s.to_rust_string_lossy(scope));
	// Only forward host-verified module keys or the active cell's host-supplied
	// filename so guest `//# sourceURL=` comments cannot spoof `baseDir`.
	let referrer_str = if bridge_state(scope).is_trusted_referrer(&raw_referrer) {
		raw_referrer
	} else {
		String::new()
	};

	let op = BridgeOp::LoadModule { specifier: specifier_str, referrer: referrer_str };
	dispatch_bridge_promise(scope, PendingBridgeKind::Module, op)
}

/// Compile, link, and evaluate a host-supplied ESM bundle to settle `import()`.
pub fn settle_module_reply(
	scope: &mut v8::PinScope<'_, '_>,
	resolver: v8::Local<'_, v8::PromiseResolver>,
	ok: bool,
	value_json: Option<&str>,
	error: Option<V8ErrorPayload>,
) {
	if !ok {
		let err_payload = error.unwrap_or_else(|| V8ErrorPayload::new("Tool call failed"));
		let err_val = v8_error_from_payload(scope, &err_payload);
		resolver.reject(scope, err_val);
		return;
	}
	let Some(bundle) = value_json.and_then(parse_module_bundle) else {
		let err = v8_error_from_payload(
			scope,
			&V8ErrorPayload::named("TypeError", "Invalid module bundle payload from host"),
		);
		resolver.reject(scope, err);
		return;
	};
	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let mut tc = tc.init();
	match load_and_evaluate_bundle(&mut tc, &bundle) {
		Ok(val) => {
			resolver.resolve(&tc, val);
		},
		Err(exc) => {
			resolver.reject(&tc, exc);
		},
	}
}

fn load_and_evaluate_bundle<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	bundle: &ModuleBundlePayload,
) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>> {
	let newly_inserted = compile_bundle_modules(tc, &bundle.modules)?;
	instantiate_and_evaluate_entry(tc, &bundle.entry, &newly_inserted).inspect_err(|_| {
		evict_modules(tc, Some(&bundle.entry), &newly_inserted);
	})
}

fn evict_modules(scope: &mut v8::PinScope<'_, '_>, entry_key: Option<&str>, keys: &[String]) {
	if let Some(entry) = entry_key {
		let state = bridge_state_mut(scope);
		state.module_cache.remove(entry);
		state.module_eval_promises.remove(entry);
	}
	let candidates: Vec<(String, Option<v8::Global<v8::Module>>)> = {
		let state = bridge_state(scope);
		keys
			.iter()
			.map(|key| (key.clone(), state.module_cache.get(key.as_str()).cloned()))
			.collect()
	};
	let to_evict: Vec<String> = candidates
		.into_iter()
		.filter_map(|(key, global_mod)| {
			if entry_key == Some(key.as_str()) {
				return Some(key);
			}
			// Preserve dependencies that already succeeded (or are still
			// evaluating asynchronously under their own top-level capability) so a
			// failing parent importer does not break independent imports of a
			// healthy dep.
			let Some(global_mod) = global_mod else {
				return Some(key);
			};
			let local_mod = v8::Local::new(scope, &global_mod);
			(local_mod.get_status() != v8::ModuleStatus::Evaluated).then_some(key)
		})
		.collect();
	let state = bridge_state_mut(scope);
	for key in to_evict {
		state.module_cache.remove(&key);
		state.module_eval_promises.remove(&key);
	}
}

fn compile_bundle_modules<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	modules: &[ModuleBundleEntry],
) -> Result<Vec<String>, v8::Local<'s, v8::Value>> {
	let mut staged = Vec::new();
	for item in modules {
		if let Some(existing) = bridge_state(tc).module_cache.get(&item.key).cloned() {
			let local_mod = v8::Local::new(tc, &existing);
			if local_mod.get_status() != v8::ModuleStatus::Errored {
				continue;
			}
			let state = bridge_state_mut(tc);
			state.module_cache.remove(&item.key);
			state.module_eval_promises.remove(&item.key);
		}
		let src_str = v8::String::new(tc, &item.source).ok_or_else(|| {
			v8_error_from_payload(tc, &V8ErrorPayload::new("Failed to allocate module source"))
		})?;
		let name_str = v8::String::new(tc, &item.key).ok_or_else(|| {
			v8_error_from_payload(tc, &V8ErrorPayload::new("Failed to allocate module name"))
		})?;
		let origin = script_origin(tc, name_str, true);
		let mut source = v8::script_compiler::Source::new(src_str, Some(&origin));
		let module = v8::script_compiler::compile_module(tc, &mut source).ok_or_else(|| {
			tc_exception_or(tc, V8ErrorPayload::named("SyntaxError", "Module compilation failed"))
		})?;
		staged.push((item.key.clone(), v8::Global::new(tc, module)));
	}
	let mut newly_inserted = Vec::with_capacity(staged.len());
	let state = bridge_state_mut(tc);
	for (key, global_mod) in staged {
		newly_inserted.push(key.clone());
		state.module_cache.insert(key, global_mod);
	}
	Ok(newly_inserted)
}

fn instantiate_and_evaluate_entry<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	entry_key: &str,
	newly_inserted: &[String],
) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>> {
	let entry_global = bridge_state(tc)
		.module_cache
		.get(entry_key)
		.cloned()
		.ok_or_else(|| {
			v8_error_from_payload(
				tc,
				&V8ErrorPayload::named("TypeError", format!("Module entry not found: {entry_key}")),
			)
		})?;

	let entry_mod = v8::Local::new(tc, &entry_global);
	if entry_mod.get_status() == v8::ModuleStatus::Uninstantiated
		&& entry_mod
			.instantiate_module(tc, resolve_module_callback)
			.is_none()
	{
		return Err(tc_exception_or(tc, V8ErrorPayload::new("Module instantiation failed")));
	}

	let ns = entry_mod.get_module_namespace();
	match entry_mod.get_status() {
		v8::ModuleStatus::Instantiated => {
			let eval_val = entry_mod
				.evaluate(tc)
				.ok_or_else(|| tc_exception_or(tc, V8ErrorPayload::new("Module evaluation failed")))?;
			if let Ok(eval_promise) = v8::Local::<v8::Promise>::try_from(eval_val) {
				if eval_promise.state() == v8::PromiseState::Pending {
					let global_promise = v8::Global::new(tc, eval_promise);
					let mut eviction_keys = newly_inserted.to_vec();
					if !eviction_keys.iter().any(|k| k == entry_key) {
						eviction_keys.push(entry_key.to_string());
					}
					bridge_state_mut(tc)
						.module_eval_promises
						.insert(entry_key.to_string(), (global_promise, eviction_keys));
				}
				return settle_module_eval_promise(tc, entry_key, eval_promise, ns);
			}
			Ok(ns)
		},
		v8::ModuleStatus::Evaluating => {
			let pending = bridge_state(tc)
				.module_eval_promises
				.get(entry_key)
				.map(|(p, _)| p.clone());
			if let Some(global_promise) = pending {
				let eval_promise = v8::Local::new(tc, &global_promise);
				return settle_module_eval_promise(tc, entry_key, eval_promise, ns);
			}
			Ok(ns)
		},
		v8::ModuleStatus::Evaluated => {
			// In V8's public API, `ModuleStatus::Evaluated` covers both finished
			// modules (`kEvaluated`) and in-flight top-level-await modules
			// (`kEvaluatingAsync`). Re-entering `evaluate()` returns this module's
			// own top-level capability promise (independent of any parent
			// importer) if async evaluation is still pending, or an
			// already-fulfilled promise if finished.
			let pending = bridge_state(tc)
				.module_eval_promises
				.get(entry_key)
				.map(|(p, _)| p.clone());
			if let Some(global_promise) = pending {
				let eval_promise = v8::Local::new(tc, &global_promise);
				return settle_module_eval_promise(tc, entry_key, eval_promise, ns);
			}
			if let Some(eval_val) = entry_mod.evaluate(tc)
				&& let Ok(eval_promise) = v8::Local::<v8::Promise>::try_from(eval_val)
			{
				if eval_promise.state() == v8::PromiseState::Pending {
					let global_promise = v8::Global::new(tc, eval_promise);
					bridge_state_mut(tc)
						.module_eval_promises
						.insert(entry_key.to_string(), (global_promise, vec![entry_key.to_string()]));
				}
				return settle_module_eval_promise(tc, entry_key, eval_promise, ns);
			}
			Ok(ns)
		},
		v8::ModuleStatus::Errored => Err(entry_mod.get_exception()),
		_ => {
			bridge_state_mut(tc).module_eval_promises.remove(entry_key);
			Ok(ns)
		},
	}
}

fn settle_module_eval_promise<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	entry_key: &str,
	eval_promise: v8::Local<'s, v8::Promise>,
	ns: v8::Local<'s, v8::Value>,
) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>> {
	match eval_promise.state() {
		v8::PromiseState::Fulfilled => {
			bridge_state_mut(tc).module_eval_promises.remove(entry_key);
			Ok(ns)
		},
		v8::PromiseState::Rejected => Err(eval_promise.result(tc)),
		v8::PromiseState::Pending => {
			let key_data = v8::String::new(tc, entry_key);
			let on_fulfilled = key_data.and_then(|d| {
				v8::Function::builder(on_module_eval_fulfilled)
					.data(d.into())
					.build(tc)
			});
			let on_rejected = key_data.and_then(|d| {
				v8::Function::builder(on_module_eval_rejected)
					.data(d.into())
					.build(tc)
			});
			if let (Some(ful), Some(rej)) = (on_fulfilled, on_rejected)
				&& let Some(chained) = eval_promise.then2(tc, ful, rej)
			{
				Ok(chained.into())
			} else {
				Ok(ns)
			}
		},
	}
}

fn tc_exception_or<'s>(
	tc: &v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	payload: V8ErrorPayload,
) -> v8::Local<'s, v8::Value> {
	tc.exception()
		.unwrap_or_else(|| v8_error_from_payload(tc, &payload))
}

fn resolve_module_callback<'s>(
	context: v8::Local<'s, v8::Context>,
	specifier: v8::Local<'s, v8::String>,
	_import_attributes: v8::Local<'s, v8::FixedArray>,
	_referrer: v8::Local<'s, v8::Module>,
) -> Option<v8::Local<'s, v8::Module>> {
	// SAFETY: Cannot avoid `unsafe`: `v8::ResolveModuleCallback` supplies only a
	// `Local<Context>` rather than a `&mut PinScope`. Sound because V8 invokes
	// this callback synchronously inside `entry_mod.instantiate_module` while
	// the isolate is entered and an enclosing `HandleScope` is live on the
	// stack.
	v8::callback_scope!(unsafe let scope, context);
	let key = specifier.to_rust_string_lossy(scope);
	let module = bridge_state(scope)
		.module_cache
		.get(&key)
		.map(|g| v8::Local::new(scope, g));
	if module.is_none() {
		throw_type_error(scope, &format!("Module not found in V8 sandbox: {key}"));
	}
	module
}

fn on_module_eval_fulfilled(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let key = args.data().to_rust_string_lossy(scope);
	let module_global = {
		let state = bridge_state_mut(scope);
		state.module_eval_promises.remove(&key);
		state.module_cache.get(&key).cloned()
	};
	if let Some(module_global) = module_global {
		let module = v8::Local::new(scope, &module_global);
		rv.set(module.get_module_namespace());
	}
}

fn on_module_eval_rejected(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	let key = args.data().to_rust_string_lossy(scope);
	let keys = bridge_state_mut(scope)
		.module_eval_promises
		.remove(&key)
		.map_or_else(Vec::new, |(_, keys)| keys);
	evict_modules(scope, Some(&key), &keys);
	scope.throw_exception(args.get(0));
}
