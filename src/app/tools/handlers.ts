import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import z from "zod";
import type { State } from "../agent/types.ts";

export type ToolExecutionResult = {
    output: string;
    status: "completed" | "invalid_arguments" | "timeout" | "error";
    exit_code?: number;
    error_type?: string;
};
export type ToolCallStatus = ToolExecutionResult["status"] | "cancelled" | "denied";
export type ToolFn = (args: unknown, state: State, signal?: AbortSignal) => ToolExecutionResult | Promise<ToolExecutionResult>;

export function toolErrorResult(error: unknown): ToolExecutionResult {
    return {
        output: String(error),
        status: "error",
        ...(error instanceof Error ? { error_type: error.name } : {}),
    };
}

export const bashTool = {
    description: "run bash commands",
    schema: z.object({
        command: z.string(),
    }),
    handler: async function runBash(args: unknown, state: State, signal?: AbortSignal): Promise<ToolExecutionResult> {
        signal?.throwIfAborted();
        const res = this.schema.safeParse(args);
        if (!res.success) {
            return { output: `bash parameters verification fail: ${z.prettifyError(res.error)}`, status: "invalid_arguments" };
        }
        const { command } = res.data;
        const child = spawn("bash", ["-c", command], { detached: process.platform !== "win32" });
        child.stdin.end();
        const kill = () => {
            // Stop the process group so pipelines and child commands stop too.
            if (process.platform !== "win32" && child.pid) {
                try {
                    process.kill(-child.pid, "SIGKILL");
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
                }
            } else {
                child.kill("SIGKILL");
            }
        };
        let failure: ToolExecutionResult | undefined;
        // Limit the process to 30 seconds and each output buffer to 10 MiB.
        const timeout = setTimeout(() => {
            failure = { output: "Error: Bash command timed out after 30 seconds.", status: "timeout" };
            kill();
        }, 30_000);
        const pending = new Promise<ToolExecutionResult>((resolve, reject) => {
            const stdout: Buffer[] = [];
            const stderr: Buffer[] = [];
            const collect = (stream: "stdout" | "stderr", chunks: Buffer[]) => {
                let size = 0;
                child[stream].on("data", (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > 10*1024*1024) {
                        failure ??= { output: `Error: Bash ${stream} exceeded 10 MiB.`, status: "error" };
                        kill();
                    } else {
                        chunks.push(chunk);
                    }
                });
            };
            collect("stdout", stdout);
            collect("stderr", stderr);
            child.once("error", reject);
            // Wait for the process and its output streams to close after cancellation.
            child.once("close", (code, exitSignal) => {
                if (signal?.aborted) reject(signal.reason);
                else if (failure) resolve(failure);
                else if (code !== 0) {
                    resolve({
                        output: `Error: Bash command failed (${exitSignal ?? code}): ${Buffer.concat(stderr).toString()}`,
                        status: "error",
                        ...(code === null ? {} : { exit_code: code }),
                    });
                }
                else resolve({ output: Buffer.concat(stdout).toString(), status: "completed" });
            });
        });
        signal?.addEventListener("abort", kill, { once: true });
        try {
            return await pending;
        } finally {
            clearTimeout(timeout);
            signal?.removeEventListener("abort", kill);
        }
    },
};

export const readFileTool = {
    description: "read a file's content",
    schema: z.object({
        filePath: z.string(),
    }),
    handler: async function runReadFile(args: unknown, state: State, signal?: AbortSignal): Promise<ToolExecutionResult> {
        signal?.throwIfAborted();
        const res = this.schema.safeParse(args);
        if (!res.success) {
            return { output: `read_file parameters verification fail: ${z.prettifyError(res.error)}`, status: "invalid_arguments" };
        }
        let filePath = res.data.filePath;
        let content;
        try {
            content = await readFile(filePath, { encoding: 'utf8', signal });
            signal?.throwIfAborted();
        } catch (err) {
            signal?.throwIfAborted();
            return toolErrorResult(err);
        }
        let hash = createHash("sha256").update(content, "utf8").digest("hex");
        state.readFileHashes.set(filePath, hash);
        return { output: content, status: "completed" };
    },
};

export const writeFileTool = {
    description: "write content to a file",
    schema: z.object({
        filePath: z.string(),
        content: z.string(),
    }),
    handler: async function runWriteFile(args: unknown, state: State, signal?: AbortSignal): Promise<ToolExecutionResult> {
        signal?.throwIfAborted();
        const res = this.schema.safeParse(args);
        if (!res.success) {
            return { output: `write_file parameter verification fail: ${z.prettifyError(res.error)}`, status: "invalid_arguments" };
        }
        let filePath = res.data.filePath;
        let content = res.data.content;
        try {
            // Create the file or replace all its content.
            await writeFile(filePath, content, { signal });
        } catch (err) {
            signal?.throwIfAborted();
            return toolErrorResult(err);
        }
        let hash = createHash("sha256").update(content, "utf8").digest("hex");
        state.readFileHashes.set(filePath, hash);
        return { output: "write file successfully", status: "completed" };
    },
};

export const editFileTool = {
    description: "Replace text in a file. The 'oldText' value must match exactly once.",
    schema: z.object({
        filePath: z.string(),
        oldText: z.string().min(1, "'oldText' must not be empty."),
        newText: z.string(),
    }),
    handler: async function runEditFile(args: unknown, state: State, signal?: AbortSignal): Promise<ToolExecutionResult> {
        signal?.throwIfAborted();
        const res = this.schema.safeParse(args);
        if (!res.success) {
            return { output: `Error: Invalid \`edit_file\` arguments: ${z.prettifyError(res.error)}`, status: "invalid_arguments" };
        }
        let filePath = res.data.filePath;
        let oldText = res.data.oldText;
        let newText = res.data.newText;
        try {
            if (!state.readFileHashes.has(filePath)) {
                return {
                    output: "Error: File has not been read yet. You need to read the file first before edit the file",
                    status: "error",
                };
            }
            const text = await readFile(filePath, { encoding: 'utf8', signal });
            signal?.throwIfAborted();
            let hash = createHash("sha256").update(text, "utf-8").digest("hex");
            if (state.readFileHashes.get(filePath) != hash) {
                return {
                    output: "Error: file content changed. You need to read the file first before edit the file",
                    status: "error",
                };
            }
            const matchStart = text.indexOf(oldText);
            if (matchStart === -1) {
                return {
                    output: "Error: The content does not contain `oldText`. Before you retry, use `read_file`.",
                    status: "error",
                };
            }
            // Reject a second match, including a match that overlaps the first one.
            if (text.indexOf(oldText, matchStart + 1) !== -1) {
                return {
                    output: "Error: The content contains `oldText` more than one time. Add more context to `oldText`.",
                    status: "error",
                };
            }
            // Insert the replacement text as literal content.
            const updatedText = text.slice(0, matchStart) + newText + text.slice(matchStart + oldText.length);
            await writeFile(filePath, updatedText, { signal });
            hash = createHash("sha256").update(updatedText, "utf8").digest("hex");
            state.readFileHashes.set(filePath, hash);
            return { output: "replace text successfully", status: "completed" };
        } catch (err) {
            signal?.throwIfAborted();
            return toolErrorResult(err);
        }
    },
};
