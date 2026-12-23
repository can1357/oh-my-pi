// Installs one MCP eval namespace; `eval-namespaces.ts` appends the `{ name, methods, groups }` spec call.
// Each method runs its session tool through the `__mcp__` bridge op, which applies the tool's own
// approval, maps its content to a value, and throws on a tool error. Groups nest as `<ns>.<group>.<method>`.
(spec => {
	const bind = (target, methods, scope) => {
		for (const method in methods) {
			const tool = methods[method];
			const label = `${scope}.${method}`;
			target[method] = args => globalThis.__omp_call_tool__("__mcp__", { tool, label, args: args ?? {} });
		}
		return target;
	};
	const namespace = bind({}, spec.methods, spec.name);
	for (const group in spec.groups ?? {}) {
		namespace[group] = Object.freeze(bind({}, spec.groups[group], `${spec.name}.${group}`));
	}
	globalThis[spec.name] = Object.freeze(namespace);
})
