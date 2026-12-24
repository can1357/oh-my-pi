{
	/* COMPUTER_OPTION_VALIDATOR */
	/* PRELUDE_ARGUMENTS */
	const MARKER_KEYS = ["__omp_fn", "__omp_re", "__omp_lit"];
	const encodeArg = (label, value) => {
		if (typeof value === "function") return { __omp_fn: serializeFunction(label, value) };
		if (value instanceof RegExp) return { __omp_re: { source: value.source, flags: value.flags } };
		if (Array.isArray(value)) return value.map(item => encodeArg(label, item));
		const prototype = value !== null && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
		if (prototype === Object.prototype || prototype === null) {
			const encoded = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeArg(label, item)]));
			// An object already shaped like a marker (screen or page data can be) is sent as a literal, never run.
			const keys = Object.keys(encoded);
			return keys.length === 1 && MARKER_KEYS.includes(keys[0]) ? { __omp_lit: encoded } : encoded;
		}
		return value;
	};
	const encodeArgs = (label, args) => {
		const trimmed = [...args];
		while (trimmed.length > 0 && trimmed[trimmed.length - 1] === undefined) trimmed.pop();
		return trimmed.map(value => encodeArg(label, value));
	};
	const invoke = async (action, options) => {
		const response = await globalThis.__omp_prelude__("computer", { ...options, action });
		const failure = response?.hasError ? response.details?.error : undefined;
		let text = typeof response?.text === "string" ? response.text : "";
		// The result ends with the failure's `name: message` line for direct calls; the error thrown below carries it here.
		const failureLine = failure ? `${failure.name}: ${failure.message}` : undefined;
		if (failureLine && text.endsWith(failureLine)) text = text.slice(0, -failureLine.length);
		if (text.length > 0) globalThis.__omp_log__("log", text);
		if (response?.hasError) {
			const error = new Error(response.details?.error?.message ?? response.text);
			error.name = response.details?.error?.name ?? "Error";
			throw error;
		}
		return response && typeof response.details === "object" && response.details !== null ? response.details : {};
	};
	const callValue = async chain => {
		const details = await invoke("call", { chain });
		return details.value;
	};
	const step = (method, args) => ({ method, args: encodeArgs("computer helper argument", args) });
	// Methods stay non-enumerable so handles display and serialize as their identity fields only.
	const defineMethod = (target, name, fn) => Object.defineProperty(target, name, { value: fn });
	const defineValueMethods = (target, methods, chain) => {
		for (const method of methods) {
			defineMethod(target, method, (...args) => callValue(chain(step(method, args))));
		}
	};

	const windowFields = ["id", "app", "title", "pid", "bounds", "focused"];
	const frameMethods = ["captureScoped", "frames", "canvas", "canvases", "renderCanvas", "presentCanvas"];
	const windowValueMethods = [
		"screenshot",
		"zoom",
		"click",
		"doubleClick",
		"move",
		"drag",
		"scroll",
		"type",
		"press",
		"raise",
		"ax",
		"holdKeys",
		"holdMouse",
		"bringToCurrentSpace",
		...frameMethods,
		"axDelta",
		"gesture",
		"startGesture",
		"advanceGesture",
		"refreshGesture",
		"finishGesture",
		"paste",
		"viewerScreenshot",
	];
	const elementFields = ["ref", "role", "nativeRole", "title", "description", "enabled", "focused", "childCount"];
	const elementValueMethods = [
		"value",
		"setValue",
		"selectText",
		"bounds",
		"attributes",
		"actions",
		"perform",
		"press",
		"type",
		"click",
		"doubleClick",
		"focus",
	];
	const desktopValueMethods = [
		"holdKeys",
		"holdMouse",
		"displays",
		"windows",
		"screenshot",
		"zoom",
		"click",
		"doubleClick",
		"move",
		"drag",
		"scroll",
		"type",
		"press",
	];

	const copyFields = (target, fields, snapshot) => {
		for (const field of fields) {
			if (snapshot[field] !== undefined)
				Object.defineProperty(target, field, { value: snapshot[field], enumerable: true });
		}
	};
	const defineElementMethods = (target, ref) => {
		const via = next => [step("ref", [ref]), next];
		defineValueMethods(target, elementValueMethods, via);
		defineMethod(target, "parent", async () => {
			const parent = await callValue(via(step("parent", [])));
			return parent ? makeElement(parent) : null;
		});
		defineMethod(target, "children", async () => (await callValue(via(step("children", [])))).map(makeElement));
	};
	const makeElement = snapshot => {
		const element = {};
		copyFields(element, elementFields, snapshot);
		defineMethod(element, "toString", () => `<element ${snapshot.ref} ${snapshot.role}>`);
		defineElementMethods(element, snapshot.ref);
		return Object.freeze(element);
	};
	const resolveElement = async chain => {
		const snapshot = await callValue(chain);
		return snapshot ? makeElement(snapshot) : null;
	};
	// `find()`'s array answers element field reads and calls with how to pick one, instead of
	// `undefined` or "is not a function".
	const foundElements = elements => {
		const pickOne = member =>
			new TypeError(
				`find() returns an array (length ${elements.length}), not one element, so it has no ${member}; pick one first: const [el] = await win.find(query)`,
			);
		for (const method of [...elementValueMethods, "parent", "children"]) {
			defineMethod(elements, method, () => {
				throw pickOne(`${method}()`);
			});
		}
		for (const field of elementFields) {
			Object.defineProperty(elements, field, {
				get: () => {
					throw pickOne(field);
				},
			});
		}
		return elements;
	};
	// `await ref("e5")` resolves the element; `ref("e5").click()` sends the element call
	// directly, so the lookup runs only when the handle itself is awaited.
	const makeRef = ref => {
		let lookup;
		const resolve = () => (lookup ??= resolveElement([step("ref", [ref])]));
		const handle = {};
		copyFields(handle, ["ref"], { ref });
		defineMethod(handle, "then", (onFulfilled, onRejected) => resolve().then(onFulfilled, onRejected));
		defineMethod(handle, "catch", onRejected => resolve().catch(onRejected));
		defineMethod(handle, "finally", onFinally => resolve().finally(onFinally));
		defineMethod(handle, "toString", () => `<element ref ${ref}>`);
		defineElementMethods(handle, ref);
		return Object.freeze(handle);
	};
	// Option names each intent helper (`win.act`, `win.expect`) takes, mapped to the host call's parameter names.
	const intentOptions = {
		act: { type: "type", setValue: "setValue", threshold: "threshold", dryRun: "dry_run" },
		expect: { threshold: "threshold" },
	};
	const intentCall = async (method, window, field, text, options) => {
		const label = `win.${method}`;
		if (typeof text !== "string" || text.trim() === "") {
			throw new TypeError(`${label}() expects a non-empty ${field} string`);
		}
		const opts = validateOptions(label, options);
		const message = unknownOptionsMessage(opts, Object.keys(intentOptions[method]), label);
		if (message) {
			const error = new Error(message);
			error.name = "ToolError";
			throw error;
		}
		const parameters = { window, [field]: text };
		for (const key in opts) if (opts[key] !== undefined) parameters[intentOptions[method][key]] = opts[key];
		const details = await invoke(method, parameters);
		return details.value;
	};
	// When observe emitted the AX text, leave it accessible without logging it a second time.
	const defineObserve = (target, via) =>
		defineMethod(target, "observe", async options => {
			const silent = Boolean(options?.silent);
			const observation = await callValue(via(step("observe", [options])));
			if (!silent && typeof observation?.ax === "string")
				Object.defineProperty(observation, "ax", { enumerable: false });
			return observation;
		});
	const makeWindow = snapshot => {
		const win = {};
		copyFields(win, windowFields, snapshot);
		defineMethod(win, "toString", () => `<window ${snapshot.id} ${snapshot.app}>`);
		const via = next => [step("window", [snapshot.id]), next];
		defineValueMethods(win, windowValueMethods, via);
		defineMethod(win, "canvasBasis", () =>
			callValue(via(step("canvasBasis", [{ windowId: win.id, pid: win.pid, app: win.app, title: win.title }]))),
		);
		for (const [namespace, methods] of [["menu", ["items", "select"]]]) {
			const nested = {};
			// Separate menu titles travel as one array, so a trailing undefined title is not trimmed away.
			for (const method of methods)
				defineMethod(nested, method, (...args) =>
					callValue(via(step(`${namespace}.${method}`, args.length > 1 ? [args] : args))),
				);
			defineMethod(win, namespace, Object.freeze(nested));
		}
		defineMethod(win, "find", async query =>
			foundElements((await callValue(via(step("find", [query])))).map(makeElement)),
		);
		defineObserve(win, via);
		defineMethod(win, "ref", makeRef);
		defineMethod(win, "act", (intent, options) => intentCall("act", snapshot.id, "intent", intent, options));
		defineMethod(win, "expect", (condition, options) =>
			intentCall("expect", snapshot.id, "condition", condition, options),
		);
		return Object.freeze(win);
	};
	const resolveWindow = async chain => {
		const snapshot = await callValue(chain);
		return snapshot ? makeWindow(snapshot) : null;
	};

	const makeDisplay = snapshot => {
		const target = {};
		copyFields(target, ["id"], snapshot);
		const via = next => [step("display", [snapshot.id]), next];
		defineValueMethods(
			target,
			[...frameMethods, ...desktopValueMethods.filter(method => method !== "displays" && method !== "windows")],
			via,
		);
		defineObserve(target, via);
		return Object.freeze(target);
	};

	const computer = {};
	defineValueMethods(computer, [...desktopValueMethods, "features", "dismissCanvas"], next => [next]);
	computer.display = async selector => makeDisplay(await callValue([step("display", [selector])]));
	for (const [namespace, methods] of [
		["apps", ["list"]],
		["systemAudio", ["backend", "record", "stop"]],
		["control", ["acquire", "release", "state"]],
	]) {
		const nested = {};
		for (const method of methods)
			defineMethod(nested, method, (...args) => callValue([step(`${namespace}.${method}`, args)]));
		if (namespace === "apps") {
			defineMethod(nested, "open", async (...args) => {
				const app = await callValue([step("apps.open", args)]);
				return app?.window ? { ...app, window: makeWindow(app.window) } : app;
			});
		}
		computer[namespace] = Object.freeze(nested);
	}
	computer.window = selector => resolveWindow([step("window", [selector])]);
	computer.focusedWindow = () => resolveWindow([step("focusedWindow", [])]);
	computer.elementAt = (x, y) => resolveElement([step("elementAt", [x, y])]);
	computer.focusedElement = () => resolveElement([step("focusedElement", [])]);
	computer.ref = makeRef;
	computer.clipboard = Object.freeze({
		read: () => callValue([step("clipboard.read", [])]),
		write: text => callValue([step("clipboard.write", [text])]),
	});
	computer.run = async (fnOrCode, options) => {
		if (typeof fnOrCode !== "function" && typeof fnOrCode !== "string") {
			throw new TypeError("computer.run() expects a function or code string");
		}
		const opts = validateOptions("computer.run", options);
		const allowed = ["args", "read_only", "timeout"];
		const message = unknownOptionsMessage(opts, allowed, "computer.run");
		if (message) {
			const error = new Error(message);
			// Match the host's strict-option ToolError rather than the facade's argument-shape TypeErrors.
			error.name = "ToolError";
			throw error;
		}
		const args = opts.args ?? [];
		if (typeof fnOrCode === "string" && (!Array.isArray(args) || args.length > 0)) {
			throw new TypeError("computer.run() passes args only to a function; a code string receives none");
		}
		if (!Array.isArray(args)) {
			throw new TypeError(
				"computer.run() args must be an array of the function's arguments after its scope: computer.run(async ({ desktop }, path) => …, { args: [path] })",
			);
		}
		const parameters = {};
		if (opts.read_only !== undefined) parameters.read_only = opts.read_only;
		if (opts.timeout !== undefined) parameters.timeout = opts.timeout;
		if (typeof fnOrCode === "function") {
			parameters.fn = serializeFunction("computer.run()", fnOrCode);
			parameters.args = encodeArgs("computer.run() argument", args);
		} else {
			parameters.code = fnOrCode;
		}
		const details = await invoke("run", parameters);
		return details.value;
	};
	computer.capabilities = async () => {
		const details = await invoke("capabilities", {});
		return "backend" in details ? details : undefined;
	};
	computer.close = async () => {
		await invoke("close", {});
	};
	globalThis.computer = Object.freeze(computer);
}
