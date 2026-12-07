import { applyUserPromptSubmit } from "../app/agent/hooks.ts";
import { agentLoop } from "../app/agent/loop.ts";
import type { TraceEvent, TraceSink } from "../app/agent/trace.ts";
import type { State } from "../app/agent/types.ts";
import { allowAllPermissionCheck } from "../app/permission/check.ts";
import type { EvalEnvironment } from "./docker.ts";

interface EvalOptions {
    environment: EvalEnvironment;
    signal: AbortSignal;
    traceSink: TraceSink;
}

export async function runEvalCase(prompt: string, { environment, signal, traceSink }: EvalOptions) {
    // The host keeps the model conversation. The container keeps tool state.
    const state: State = {
        messages: [],
        loopCount: 0,
        readFileHashes: new Map(),
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
    };
    const query = await applyUserPromptSubmit({ query: prompt, history: state.messages });
    state.messages.push({ role: "user", content: [{ type: "text", text: query }] });

    // The `run.started` event gives the model name and the attempt ID.
    // The attempt ID links the result to its trace.
    let started: Extract<TraceEvent, { type: "run.started" }> | undefined;
    // Eval skips approval prompts because `environment.executeTool` sends tool calls to the container.
    const result = await agentLoop(state, allowAllPermissionCheck, signal, event => {
        if (event.type === "run.started") started = event;
        traceSink(event);
    }, undefined, environment.executeTool);
    if (!started) throw new Error("The agent did not report a run start.");

    const attempt = { attemptId: started.attempt_id, model: started.model };
    if (result.stop_reason !== "completed") return { ...attempt, ...result };
    try {
        const patch = await environment.collectPatch(signal);
        return { ...attempt, stop_reason: result.stop_reason, patch };
    } catch (error) {
        if (signal.aborted) return { ...attempt, stop_reason: "cancelled" as const };
        throw error;
    }
}
