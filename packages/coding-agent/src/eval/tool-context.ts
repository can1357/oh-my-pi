import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ToolSession } from "../tools";

/** Retain the owning eval call's steering policy on host-dispatched nested tools. */
export function evalToolContext(
	session: ToolSession,
	getParent?: () => AgentToolContext | undefined,
): AgentToolContext | undefined {
	const context = session.getToolContext?.();
	const parent = getParent?.();
	if (!context || !parent) return context;
	return {
		...context,
		permissionSteeringSignal: parent.toolCall?.steeringSignal ?? parent.permissionSteeringSignal,
		primarySessionToolCall: parent.primarySessionToolCall,
		userSteeringInterruptible: parent.toolCall?.userSteeringInterruptible ?? parent.userSteeringInterruptible,
	};
}
