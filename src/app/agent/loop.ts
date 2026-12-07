import { type ModelConfig, type ModelTextEvent, llmStream } from "../../adapter/llm.ts";
import type { AssistantMessage, InvalidToolCall, State, ToolCall, ToolResultMessage } from "./types.ts";
import { applyModelResponse, applyPostToolUse, applyPreToolUse, applyStop } from "./hooks.ts";
import { runTool, TOOL_DEFINITIONS } from "../tools/registry.ts";
import type { PermissionCheck } from "../permission/check.ts";
import { toolErrorResult, type ToolCallStatus, type ToolExecutionResult } from "../tools/handlers.ts";
import { createRunTrace, summarizeToolFailure, type EmitTrace, type RunStopReason, type TraceSink } from "./trace.ts";

const MODEL: ModelConfig = {
    api: "anthropic-messages",
    model: "deepseek-flash",
};

type AgentLoopResult = 
    | { message: AssistantMessage, stop_reason: "completed"}
    | { error: unknown, stop_reason: "model_error"}
    | { stop_reason: "cancelled" }

export type AgentOutputEvent = ModelTextEvent | { type: "tool.finished"; tool_name: string; status: ToolCallStatus };
type AgentOutputSink = (event: AgentOutputEvent) => void;

/**
 * Run the model and its tool calls until a response has no tool calls.
 * Append each response and tool result to `messages` in place.
 * Return a separate result for a model error or a user cancellation.
 * If the caller supplies `onOutput`, send reply text, thinking text, and tool status to it.
 * The caller can provide an executor for tools that run in a separate environment.
 */
export async function agentLoop(
    state: State,
    permissionCheck: PermissionCheck,
    signal?: AbortSignal,
    traceSink?: TraceSink,
    onOutput?: AgentOutputSink,
    executeTool: typeof runTool = runTool,
): Promise<AgentLoopResult> {
    const trace = traceSink && createRunTrace(traceSink);
    // Use a monotonic clock to measure elapsed time.
    const startedAt = performance.now();
    trace?.({ type: "run.started", model: MODEL.model });
    let stopReason: RunStopReason = "error";
    try {
        const result = await runAgentLoop(state, permissionCheck, executeTool, signal, trace, onOutput);
        stopReason = result.stop_reason;
        return result;
    } finally {
        // Record the end of the run on return or when an error propagates.
        trace?.({ type: "run.finished", duration_ms: performance.now() - startedAt, stop_reason: stopReason });
    }
}

async function runAgentLoop(
    state: State,
    permissionCheck: PermissionCheck,
    executeTool: typeof runTool,
    signal?: AbortSignal,
    trace?: EmitTrace,
    onOutput?: AgentOutputSink,
): Promise<AgentLoopResult> {
    const messages = state.messages;
    let round = 0;
    while (true) {
        state.loopCount++;
        // After a cancellation, do not start another model request.
        if (signal?.aborted) return { stop_reason: "cancelled" };
        round++;
        let response: AssistantMessage | undefined;
        trace?.({ type: "model.started", round });
        const startedAt = performance.now();
        try {
            try {
                response = await llmStream({
                    model: MODEL,
                    systemPrompt: "You are a thinking machine.",
                    messages,
                    tools: TOOL_DEFINITIONS,
                }, { signal, onText: onOutput });
            } finally {
                trace?.({
                    type: "model.finished",
                    round,
                    duration_ms: performance.now() - startedAt,
                    status: signal?.aborted ? "cancelled" : response ? "completed" : "error",
                    usage: response && { ...response.usage },
                });
            }
            // Record usage before the cancellation check can discard the response.
            await applyModelResponse(response, state);
        } catch (e) {
            if (signal?.aborted) return { stop_reason: "cancelled" };
            return {error: e, stop_reason: "model_error"};
        }
        // A cancellation can occur as the model request ends.
        if (signal?.aborted) return { stop_reason: "cancelled" };
        // Keep the response before its tool results in the message history.
        messages.push(response);

        const toolCalls = response.content.filter((item): item is ToolCall | InvalidToolCall => item.type === "toolCall");
        if (toolCalls.length > 0) {
            // Run the tool calls in the order of the response.
            for (const call of toolCalls) {
                const result = await executeToolCall(call, state, permissionCheck, executeTool, signal, round, trace, onOutput);
                messages.push(result);
            }
            // The next model request includes all tool results from this response.
        } else {
            // The loop stops normally only for a response without tool calls.
            await applyStop(response, state);
            return {message: response, stop_reason: "completed"};
        }
    }
}

/**
 * If the turn is active and the call has object arguments, run the pre-tool hook and check permission.
 * Run the tool if permission allows it. Apply the post-tool hook if the turn is still active.
 * Send the final status to trace and CLI output when enabled.
 * Return a tool result message for the model.
 */
async function executeToolCall(
    call: ToolCall | InvalidToolCall,
    state: State,
    permissionCheck: PermissionCheck,
    executeTool: typeof runTool,
    signal: AbortSignal | undefined,
    round: number,
    trace?: EmitTrace,
    onOutput?: AgentOutputSink,
): Promise<ToolResultMessage> {
    const traceFields = { round, tool_call_id: call.id, tool_name: call.name };
    trace?.({
        type: "tool.started",
        ...traceFields,
        arguments: "argumentError" in call ? call.rawArguments : call.arguments,
    });
    const startedAt = performance.now();
    let status: ToolCallStatus = "error";
    let output = "";
    let toolResult: ToolExecutionResult | undefined;
    try {
        // Keep a result for each call, even if cancellation prevents its execution.
        if (signal?.aborted) {
            status = "cancelled";
            output = "Tool execution cancelled before it started.";
        } else if ("argumentError" in call) {
            status = "invalid_arguments";
            output = call.argumentError;
        } else {
            call = await applyPreToolUse(call);
            signal?.throwIfAborted();
            const finding = await permissionCheck(call, signal);
            signal?.throwIfAborted();
            if (finding.permission === "allow") {
                toolResult = await executeTool(call, state, signal);
                output = toolResult.output;
                status = toolResult.status;
            } else {
                status = "denied";
                output = finding.permission + ": " + finding.message;
            }
            if (!signal?.aborted) output = await applyPostToolUse(call, output);
        }
    } catch (error) {
        if (!signal?.aborted) {
            status = "error";
            toolResult = toolErrorResult(error);
            throw error;
        }
        status = "cancelled";
        output = "Tool execution cancelled.";
        toolResult = undefined;
    } finally {
        trace?.({
            type: "tool.finished",
            ...traceFields,
            duration_ms: performance.now() - startedAt,
            status,
            ...(status === "completed" ? {} : {
                diagnostic: status === "denied" ? "Tool permission denied." : summarizeToolFailure(toolResult?.output ?? output),
                exit_code: toolResult?.exit_code,
                error_type: toolResult?.error_type,
            }),
        });
        onOutput?.({ type: "tool.finished", tool_name: call.name, status });
    }
    return { role: "tool", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: output }] };
}

