import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { runTool } from "../app/tools/registry.ts";
import { CONTAINER_SNAPSHOT, snapshotCheckout } from "./checkout.ts";
import type { WorkerReply, WorkerRequest } from "./worker.ts";

export interface EvalEnvironment {
    executeTool: typeof runTool;
    collectPatch: (signal: AbortSignal) => Promise<string>;
}

export type DockerEvalStage = "image_build" | "container_setup" | "cleanup";
type DockerEvalProgress = { stage: DockerEvalStage; workerImageId?: string };

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));

async function docker(args: string[], signal?: AbortSignal, timeout = 30_000) {
    const { stdout } = await execFileAsync("docker", args, { encoding: "utf8", signal, timeout });
    return stdout.trim();
}

async function withWorker<T>(container: string, baseCommit: string, signal: AbortSignal, run: (env: EvalEnvironment) => Promise<T>) {
    // The `worker` variable holds the Docker client process on the host.
    // Docker connects the client stdin and stdout to the container worker.
    const worker = spawn("docker", ["start", "--attach", "--interactive", container], { stdio: ["pipe", "pipe", "inherit"] });
    const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity });
    const replies = lines[Symbol.asyncIterator]();
    let workerError: Error | undefined;
    worker.once("error", error => { workerError = error; });
    worker.stdin.on("error", error => { workerError ??= error; });

    async function request(command: WorkerRequest, requestSignal: AbortSignal) {
        requestSignal.throwIfAborted();
        // Abort the attached client immediately. The outer cleanup removes the container and its processes.
        const abort = () => worker.kill("SIGKILL");
        requestSignal.addEventListener("abort", abort, { once: true });
        try {
            // Each request and reply uses one JSON line. The agent loop waits for each tool reply.
            worker.stdin.write(JSON.stringify(command) + "\n");
            const response = await replies.next();
            requestSignal.throwIfAborted();
            if (response.done) throw workerError ?? new Error("The Docker eval worker exited before replying.");
            const reply: WorkerReply = JSON.parse(response.value);
            if ("error" in reply) throw new Error(reply.error);
            return reply.value;
        } finally {
            requestSignal.removeEventListener("abort", abort);
        }
    }

    try {
        await request({ type: "setup", baseCommit }, AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
        return await run({
            executeTool: async (call, _state, toolSignal = signal) => {
                const result = await request({ type: "tool", call }, toolSignal);
                if (result === null || typeof result !== "object") throw new Error("The Docker worker returned an invalid tool result.");
                return result;
            },
            collectPatch: async patchSignal => {
                const patch = await request({ type: "patch", baseCommit }, patchSignal);
                if (typeof patch !== "string") throw new Error("The Docker worker returned an invalid patch.");
                return patch;
            },
        });
    } finally {
        lines.close();
        worker.stdin.destroy();
        worker.kill("SIGKILL");
    }
}

export async function withDockerEval<T>({ checkout, baseCommit, baseImage, image, signal, onProgress }: {
    checkout: string;
    baseCommit: string;
    baseImage?: string;
    image?: string;
    signal: AbortSignal;
    onProgress?: (progress: DockerEvalProgress) => void;
}, run: (env: EvalEnvironment) => Promise<T>) {
    const staging = await mkdtemp(join(tmpdir(), "shrimp-eval-"));
    const container = `shrimp-eval-${randomUUID()}`;
    let completed = false;
    try {
        const snapshot = join(staging, "base.git");
        await snapshotCheckout(checkout, baseCommit, snapshot, signal);
        const buildOptions = baseImage === undefined
            ? ["--tag", "shrimp-eval:local"]
            : ["--target", "swebench", "--build-arg", `SWEBENCH_IMAGE=${baseImage}`];
        if (image === undefined) onProgress?.({ stage: "image_build" });
        const workerImage = image ?? await docker([
            "build", "--load", "--quiet", ...buildOptions, "--file", join(root, "src/eval/Dockerfile"), root,
        ], signal, 300_000);
        onProgress?.({ stage: "container_setup", workerImageId: image === undefined ? workerImage : undefined });
        signal.throwIfAborted();

        try {
            // Use a known name so cleanup can find the container even if creation is interrupted.
            await docker([
                "create", "--pull=never", "--name", container, "--interactive", "--init",
                "--network=none", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=512",
                "--workdir", "/workspace", "--entrypoint", "node", "--", workerImage, "/opt/shrimp/src/eval/worker.ts",
            ]);
            if (onProgress) {
                const actualImageId = await docker(["container", "inspect", "--format", "{{.Image}}", container], signal, 5_000)
                    .catch(() => undefined);
                onProgress({ stage: "container_setup", workerImageId: actualImageId });
            }
            signal.throwIfAborted();
            await docker(["cp", snapshot, `${container}:${CONTAINER_SNAPSHOT}`], signal, 120_000);
            signal.throwIfAborted();
            const result = await withWorker(container, baseCommit, signal, run);
            completed = true;
            onProgress?.({ stage: "cleanup" });
            return result;
        } finally {
            await docker(["rm", "--force", "--volumes", container]).catch(error => {
                if (String(error).includes(`No such container: ${container}`)) return;
                if (completed) throw error;
                console.error(String(error));
            });
        }
    } finally {
        await rm(staging, { recursive: true, force: true }).catch(error => {
            if (completed) throw error;
            console.error(String(error));
        });
    }
}
