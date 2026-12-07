import { randomUUID } from "node:crypto";
import type { InvalidToolCall, ToolCall, Usage } from "./types.ts";
import type { ToolCallStatus } from "../tools/handlers.ts";

export type RunStopReason = "completed" | "cancelled" | "model_error" | "error";

type ToolTraceFields = { round: number; tool_call_id: string; tool_name: string };

type TraceEventData =
    | { type: "run.started"; model: string }
    | { type: "run.finished"; duration_ms: number; stop_reason: RunStopReason }
    | { type: "model.started"; round: number }
    | { type: "model.finished"; round: number; duration_ms: number; status: "completed" | "cancelled" | "error"; usage?: Usage }
    | ({ type: "tool.started"; arguments: ToolCall["arguments"] | InvalidToolCall["rawArguments"] } & ToolTraceFields)
    | ({
        type: "tool.finished";
        duration_ms: number;
        status: ToolCallStatus;
        diagnostic?: string;
        exit_code?: number;
        error_type?: string;
    } & ToolTraceFields);

export type TraceEvent = TraceEventData & {
    attempt_id: string;
    sequence: number;
    timestamp: string;
};

export type TraceSink = (event: TraceEvent) => void;
export type EmitTrace = (event: TraceEventData) => void;

/** Keep the last diagnostic line, where a traceback usually names the exception. */
export function summarizeToolFailure(output: string): string {
    const trimmed = output.trimEnd();
    const lastBreak = Math.max(trimmed.lastIndexOf("\r"), trimmed.lastIndexOf("\n"));
    return trimmed.slice(lastBreak + 1).trimStart().slice(0, 240);
}

/** All events in a run have the same attempt ID. The sequence number increases for each event. */
export function createRunTrace(sink: TraceSink): EmitTrace {
    const attempt_id = randomUUID();
    let sequence = 0;
    return event => sink({ ...event, attempt_id, sequence: ++sequence, timestamp: new Date().toISOString() });
}
