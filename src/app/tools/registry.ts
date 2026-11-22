import { z } from "zod";
import type { State, ToolCall } from "../agent/types.ts";
import type { ToolDefinition } from "./definitions.ts";
import { bashTool, editFileTool, readFileTool, writeFileTool, type ToolExecutionResult, type ToolFn } from "./handlers.ts";

interface RegisteredTool {
    description: string;
    schema: z.ZodObject;
    handler: ToolFn;
}

// The registry key is the tool name in both the model request and the tool call.
const registry = new Map<string, RegisteredTool>([
    ["bash", bashTool],
    ["read_file", readFileTool],
    ["write_file", writeFileTool],
    ["edit_file", editFileTool],
]);

export const TOOL_DEFINITIONS: ToolDefinition[] = Array.from(registry, ([name, tool]) => ({
    name,
    description: tool.description,
    parameters: z.toJSONSchema(tool.schema) as ToolDefinition["parameters"],
}));

export async function runTool(call: ToolCall, state: State, signal?: AbortSignal): Promise<ToolExecutionResult> {
    signal?.throwIfAborted();
    const tool = registry.get(call.name);
    if (!tool) return { status: "error", output: `Unknown tool: ${call.name}` };
    try {
        // Call the handler on the tool object so it can validate arguments with this.schema.
        return await tool.handler(call.arguments, state, signal);
    } catch (error) {
        // Let the agent handle cancellation before converting a handler failure to a tool result.
        signal?.throwIfAborted();
        return { output: String(error), status: "error" };
    }
}
