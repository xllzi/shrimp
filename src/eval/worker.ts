import { createInterface } from "node:readline";
import type { State, ToolCall } from "../app/agent/types.ts";
import type { ToolExecutionResult } from "../app/tools/handlers.ts";
import { runTool } from "../app/tools/registry.ts";
import { collectPatch, prepareContainerCheckout } from "./checkout.ts";

export type WorkerRequest = { type: "setup" | "patch"; baseCommit: string } | { type: "tool"; call: ToolCall };
export type WorkerReply = { value: null | string | ToolExecutionResult } | { error: string };

const state: State = {
    messages: [],
    loopCount: 0,
    readFileHashes: new Map(),
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
};

// Keep file hashes for the lifetime of the checkout so read_file and edit_file can share them.
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let reply: WorkerReply;
    try {
        const command: WorkerRequest = JSON.parse(line);
        switch (command.type) {
            case "setup":
                await prepareContainerCheckout(command.baseCommit);
                reply = { value: null };
                break;
            case "tool":
                reply = { value: await runTool(command.call, state) };
                break;
            case "patch":
                reply = { value: await collectPatch(command.baseCommit) };
                break;
        }
    } catch (error) {
        reply = { error: String(error) };
    }
    // Use stdout for JSON replies. Send diagnostic text to stderr.
    process.stdout.write(JSON.stringify(reply) + "\n");
}
