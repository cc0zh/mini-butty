import type { HostToolApprovalInspector, HostToolDefinition } from './types.js';

const INTERNAL_TOOL_APPROVAL_INSPECTORS = new WeakMap<
  HostToolDefinition,
  HostToolApprovalInspector
>();

/**
 * Registers an internal trusted approval target inspector for a built-in scoped tool
 * without altering the tool's public return type or hardcoding tool logic in Execution Host.
 */
export function registerToolApprovalInspector(
  tool: HostToolDefinition,
  inspector: HostToolApprovalInspector
): void {
  INTERNAL_TOOL_APPROVAL_INSPECTORS.set(tool, inspector);
}

export function getToolApprovalInspector(
  tool: HostToolDefinition
): HostToolApprovalInspector | undefined {
  return INTERNAL_TOOL_APPROVAL_INSPECTORS.get(tool);
}
