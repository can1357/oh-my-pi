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
	if let Some(canonical_key) = crate::virtual_modules::canonical_virtual_key(&specifier_str) {
		let resolver = v8::PromiseResolver::new(scope)?;
		let promise = resolver.get_promise(scope);
		settle_in_try_catch(scope, resolver, |tc| load_and_evaluate_virtual(tc, canonical_key));
		return Some(promise);
	}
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

fn settle_in_try_catch<'s, 'i>(
	scope: &mut v8::PinScope<'s, 'i>,
	resolver: v8::Local<'_, v8::PromiseResolver>,
	f: impl FnOnce(
		&mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'i>>>,
	) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>>,
) {
	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let mut tc = tc.init();
	match f(&mut tc) {
		Ok(val) => {
			resolver.resolve(&tc, val);
		},
		Err(exc) => {
			resolver.reject(&tc, exc);
		},
	}
}

/// Compile, link, and evaluate a host-supplied ESM bundle to settle `import()`.
pub fn settle_module_reply(
	scope: &mut v8::PinScope<'_, '_>,
	resolver: v8::Local<'_, v8::PromiseResolver>,
	value_json: Option<&str>,
) {
	let Some(bundle) = value_json.and_then(parse_module_bundle) else {
		let err = v8_error_from_payload(
			scope,
			&V8ErrorPayload::named("TypeError", "Invalid module bundle payload from host"),
		);
		resolver.reject(scope, err);
		return;
	};
	settle_in_try_catch(scope, resolver, |tc| load_and_evaluate_bundle(tc, &bundle));
}

fn load_and_evaluate_virtual<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	canonical_key: &'static str,
) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>> {
	let _ = get_or_create_virtual_module(tc, canonical_key)?;
	instantiate_and_evaluate_entry(tc, canonical_key, &[])
}

fn get_or_create_virtual_module<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	canonical_key: &'static str,
) -> Result<v8::Local<'s, v8::Module>, v8::Local<'s, v8::Value>> {
	if let Some(existing) = bridge_state(scope)
		.module_cache
		.get(canonical_key)
		.map(|g| v8::Local::new(&*scope, g))
	{
		return Ok(existing);
	}
	let resolve_fn = crate::bridge::ensure_resolve_builtin(scope)
		.map_err(|msg| v8_error_from_payload(scope, &V8ErrorPayload::new(msg)))?;
	let key_str = v8::String::new(scope, canonical_key).ok_or_else(|| {
		v8_error_from_payload(scope, &V8ErrorPayload::new("Failed to allocate virtual module key"))
	})?;
	let global = scope.get_current_context().global(scope);
	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let mut tc = tc.init();
	let ns_val = resolve_fn
		.call(&tc, global.into(), &[key_str.into()])
		.ok_or_else(|| {
			tc_exception_or(&tc, V8ErrorPayload::new("Failed to initialize virtual module"))
		})?;
	let ns_obj = v8::Local::<v8::Object>::try_from(ns_val).map_err(|_| {
		v8_error_from_payload(
			&tc,
			&V8ErrorPayload::named(
				"TypeError",
				format!("Virtual module {canonical_key} did not return an exports object"),
			),
		)
	})?;
	let prop_names = ns_obj
		.get_own_property_names(&tc, v8::GetPropertyNamesArgs::default())
		.ok_or_else(|| {
			tc_exception_or(&tc, V8ErrorPayload::new("Failed to enumerate virtual module exports"))
		})?;
	let len = prop_names.length();
	let mut export_names = Vec::with_capacity(len as usize);
	for i in 0..len {
		if let Some(val) = prop_names.get_index(&tc, i)
			&& let Ok(s) = v8::Local::<v8::String>::try_from(val)
		{
			export_names.push(s);
		}
	}
	let module =
		v8::Module::create_synthetic_module(&tc, key_str, &export_names, evaluate_synthetic_module);
	let global_mod = v8::Global::new(&tc, module);
	let global_ns = v8::Global::new(&tc, ns_obj);
	let state = bridge_state_mut(&mut tc);
	state
		.synthetic_modules
		.push((global_mod.clone(), global_ns));
	state
		.module_cache
		.insert(canonical_key.to_string(), global_mod);
	Ok(module)
}

fn evaluate_synthetic_module<'s>(
	context: v8::Local<'s, v8::Context>,
	module: v8::Local<'s, v8::Module>,
) -> Option<v8::Local<'s, v8::Value>> {
	// SAFETY: `v8::SyntheticModuleEvaluationSteps` passes `Local<Context>` while
	// the isolate is entered and an enclosing `HandleScope` is live inside
	// `module.evaluate(...)`.
	v8::callback_scope!(unsafe let scope, context);
	let idx = {
		let scope_ref = &*scope;
		bridge_state(scope_ref)
			.synthetic_modules
			.iter()
			.position(|(m, _)| v8::Local::new(scope_ref, m) == module)?
	};
	let (_, ns_global) = bridge_state_mut(scope).synthetic_modules.swap_remove(idx);
	let ns_obj = v8::Local::new(scope, &ns_global);
	let prop_names = ns_obj.get_own_property_names(scope, v8::GetPropertyNamesArgs::default())?;
	for i in 0..prop_names.length() {
		let Some(key_val) = prop_names.get_index(scope, i) else {
			continue;
		};
		let Ok(key_str) = v8::Local::<v8::String>::try_from(key_val) else {
			continue;
		};
		let val = ns_obj.get(scope, key_val)?;
		module.set_synthetic_module_export(scope, key_str, val)?;
	}
	let resolver = v8::PromiseResolver::new(scope)?;
	resolver.resolve(scope, v8::undefined(scope).into());
	Some(resolver.get_promise(scope).into())
}

fn load_and_evaluate_bundle<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	bundle: &ModuleBundlePayload,
) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>> {
	let newly_inserted = compile_bundle_modules(tc, &bundle.modules)?;
	instantiate_and_evaluate_entry(tc, &bundle.entry, &newly_inserted).inspect_err(|_| {
		evict_modules(tc, &bundle.entry, &newly_inserted);
	})
}

fn is_module_evaluated(
	scope: &mut v8::PinScope<'_, '_>,
	module: v8::Local<'_, v8::Module>,
) -> bool {
	if module.get_status() != v8::ModuleStatus::Evaluated || scope.is_execution_terminating() {
		return false;
	}
	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let tc = tc.init();
	module
		.evaluate(&tc)
		.and_then(|v| v8::Local::<v8::Promise>::try_from(v).ok())
		.is_some_and(|p| p.state() == v8::PromiseState::Fulfilled)
}

pub(crate) fn evict_pending_module_evals(scope: &mut v8::PinScope<'_, '_>) {
	let pending: Vec<(String, v8::Global<v8::Promise>, Vec<String>)> = bridge_state_mut(scope)
		.module_eval_promises
		.drain()
		.map(|(key, (promise, keys))| (key, promise, keys))
		.collect();
	for (entry_key, promise_global, keys) in pending {
		let settled = v8::Local::new(scope, &promise_global).state() == v8::PromiseState::Fulfilled;
		if !settled {
			evict_modules(scope, &entry_key, &keys);
		}
	}
}

fn evict_modules(scope: &mut v8::PinScope<'_, '_>, entry_key: &str, keys: &[impl AsRef<str>]) {
	let mut to_evict = Vec::new();
	for key in keys {
		let key = key.as_ref();
		if key == entry_key {
			continue;
		}
		// Preserve dependencies that already succeeded so a failing parent
		// importer does not break independent imports of a healthy dep, while
		// still evicting dependencies whose TLA remains pending or errored.
		let module = bridge_state(scope)
			.module_cache
			.get(key)
			.map(|g| v8::Local::new(&*scope, g));
		if !module.is_some_and(|m| is_module_evaluated(scope, m)) {
			to_evict.push(key);
		}
	}
	let state = bridge_state_mut(scope);
	state.module_cache.remove(entry_key);
	state.module_eval_promises.remove(entry_key);
	for key in to_evict {
		state.module_cache.remove(key);
		state.module_eval_promises.remove(key);
	}
}

fn compile_bundle_modules<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	modules: &[ModuleBundleEntry],
) -> Result<Vec<String>, v8::Local<'s, v8::Value>> {
	let mut staged = Vec::new();
	for item in modules {
		if let Some(status) = bridge_state(tc)
			.module_cache
			.get(&item.key)
			.map(|g| v8::Local::new(&*tc, g).get_status())
		{
			if status != v8::ModuleStatus::Errored {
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
	let entry_mod = bridge_state(tc)
		.module_cache
		.get(entry_key)
		.map(|g| v8::Local::new(&*tc, g))
		.ok_or_else(|| {
			v8_error_from_payload(
				tc,
				&V8ErrorPayload::named("TypeError", format!("Module entry not found: {entry_key}")),
			)
		})?;

	if entry_mod.get_status() == v8::ModuleStatus::Uninstantiated
		&& entry_mod
			.instantiate_module(tc, resolve_module_callback)
			.is_none()
	{
		return Err(tc_exception_or(tc, V8ErrorPayload::new("Module instantiation failed")));
	}

	let ns = entry_mod.get_module_namespace();
	let status = entry_mod.get_status();
	match status {
		v8::ModuleStatus::Instantiated => {
			let eval_val = entry_mod
				.evaluate(tc)
				.ok_or_else(|| tc_exception_or(tc, V8ErrorPayload::new("Module evaluation failed")))?;
			if let Ok(eval_promise) = v8::Local::<v8::Promise>::try_from(eval_val) {
				return settle_module_eval_promise(tc, entry_key, eval_promise, ns, newly_inserted);
			}
			Ok(ns)
		},
		v8::ModuleStatus::Evaluating | v8::ModuleStatus::Evaluated => {
			// In V8's public API, `ModuleStatus::Evaluated` covers both finished
			// modules (`kEvaluated`) and in-flight top-level-await modules
			// (`kEvaluatingAsync`). Re-entering `evaluate()` on `Evaluated`
			// returns this module's own top-level capability promise (independent
			// of any parent importer) if async evaluation is still pending, or an
			// already-fulfilled promise if finished.
			if let Some(eval_promise) = bridge_state(tc)
				.module_eval_promises
				.get(entry_key)
				.map(|(p, _)| v8::Local::new(&*tc, p))
			{
				return settle_module_eval_promise(tc, entry_key, eval_promise, ns, &[]);
			}
			if status == v8::ModuleStatus::Evaluated
				&& let Some(eval_val) = entry_mod.evaluate(tc)
				&& let Ok(eval_promise) = v8::Local::<v8::Promise>::try_from(eval_val)
			{
				return settle_module_eval_promise(tc, entry_key, eval_promise, ns, &[]);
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
	eviction_keys: &[String],
) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>> {
	match eval_promise.state() {
		v8::PromiseState::Fulfilled => {
			bridge_state_mut(tc).module_eval_promises.remove(entry_key);
			Ok(ns)
		},
		v8::PromiseState::Rejected => Err(eval_promise.result(tc)),
		v8::PromiseState::Pending => {
			if !bridge_state(tc)
				.module_eval_promises
				.contains_key(entry_key)
			{
				let global_promise = v8::Global::new(tc, eval_promise);
				bridge_state_mut(tc)
					.module_eval_promises
					.insert(entry_key.to_string(), (global_promise, eviction_keys.to_vec()));
			}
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
	if let Some(module) = bridge_state(scope)
		.module_cache
		.get(&key)
		.map(|g| v8::Local::new(scope, g))
	{
		return Some(module);
	}
	if let Some(canonical_key) = crate::virtual_modules::canonical_virtual_key(&key) {
		match get_or_create_virtual_module(scope, canonical_key) {
			Ok(module) => return Some(module),
			Err(exc) => {
				scope.throw_exception(exc);
				return None;
			},
		}
	}
	throw_type_error(scope, &format!("Module not found in V8 sandbox: {key}"));
	None
}

fn on_module_eval_fulfilled(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let key = args.data().to_rust_string_lossy(scope);
	bridge_state_mut(scope).module_eval_promises.remove(&key);
	let scope_ref = &*scope;
	if let Some(module) = bridge_state(scope_ref)
		.module_cache
		.get(&key)
		.map(|g| v8::Local::new(scope_ref, g))
	{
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
	evict_modules(scope, &key, &keys);
	scope.throw_exception(args.get(0));
}
