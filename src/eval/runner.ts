import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { applyUserPromptSubmit } from "../app/agent/hooks.ts";
import { agentLoop } from "../app/agent/loop.ts";
import type { TraceEvent, TraceSink } from "../app/agent/trace.ts";
import type { State } from "../app/agent/types.ts";
import type { PermissionCheck } from "../app/permission/check.ts";

interface EvalCase {
    prompt: string;
    baseCommit: string;
}

interface EvalOptions {
    permissionCheck: PermissionCheck;
    signal: AbortSignal;
    traceSink: TraceSink;
}

const execFileAsync = promisify(execFile);

async function git(args: string[], signal: AbortSignal, env = process.env): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
        encoding: "utf8", env, signal, timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
}

async function collectPatch(baseCommit: string, signal: AbortSignal): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "shrimp-eval-index-"));
    const index = join(directory, "index");
    try {
        // Stage in a copy so the snapshot includes new files and preserves the checkout's index.
        const currentIndex = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"], signal);
        const env = { ...process.env, GIT_INDEX_FILE: index };
        try {
            await copyFile(currentIndex.replace(/\r?\n$/, ""), index);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            // If the checkout has no index, load `HEAD` into the temporary index.
            await git(["read-tree", "HEAD"], signal, env);
        }
        await git(["add", "-A"], signal, env);
        return await git([
            "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-color",
            "--src-prefix=a/", "--dst-prefix=b/", baseCommit, "--",
        ], signal, env);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

/** Run one task from the root of its dedicated checkout. Tools use this process's working directory. */
export async function runEvalCase({ prompt, baseCommit }: EvalCase, { permissionCheck, signal, traceSink }: EvalOptions) {
    // A clean checkout at the base commit keeps earlier edits out of this case's patch.
    const prefix = await git(["rev-parse", "--show-prefix"], signal);
    if (prefix.trimEnd()) throw new Error("Evaluation must start at the checkout root.");
    const head = (await git(["rev-parse", "HEAD"], signal)).trimEnd();
    if (head !== baseCommit) throw new Error(`Expected checkout at ${baseCommit}, found ${head}.`);
    const status = await git(["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"], signal);
    if (status) throw new Error("Evaluation requires a clean checkout.");

    // Each case gets its own message history and file hashes.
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
    const result = await agentLoop(state, permissionCheck, signal, event => {
        if (event.type === "run.started") started = event;
        traceSink(event);
    });
    if (!started) throw new Error("The agent did not report a run start.");

    const attempt = { attemptId: started.attempt_id, model: started.model };
    if (result.stop_reason !== "completed") return { ...attempt, ...result };
    try {
        const patch = await collectPatch(head, signal);
        return { ...attempt, stop_reason: result.stop_reason, patch };
    } catch (error) {
        if (signal.aborted) return { ...attempt, stop_reason: "cancelled" as const };
        throw error;
    }
}
