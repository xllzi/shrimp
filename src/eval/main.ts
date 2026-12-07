import { mkdir, mkdtemp, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { z } from "zod";
import { createJsonlTraceSink } from "../adapter/trace.ts";
import { withDockerEval } from "./docker.ts";
import { runEvalCase } from "./runner.ts";

const usage = "Usage: npm run eval -- <case.json> <checkout> [output-root] [--timeout-seconds 300] [--image IMAGE]";

const instanceSchema = z.object({
    instance_id: z.string().min(1),
    base_commit: z.string().min(1),
    problem_statement: z.string().min(1),
    image: z.string().min(1).optional(),
});

function inCheckout(checkout: string, path: string): boolean {
    const subpath = relative(checkout, path);
    return !isAbsolute(subpath) && subpath !== ".." && !subpath.startsWith(`..${sep}`);
}

async function useProjectGateway() {
    let contents: string;
    try {
        contents = await readFile(".env", "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }

    const config = parseEnv(contents);
    if (!config.ANTHROPIC_BASE_URL || !(config.ANTHROPIC_API_KEY || config.ANTHROPIC_AUTH_TOKEN)) return;

    // Use the gateway and its credentials from the same file.
    for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS"]) {
        const value = config[name];
        if (value) process.env[name] = value;
        else delete process.env[name];
    }
}

async function main() {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            help: { type: "boolean", short: "h" },
            "timeout-seconds": { type: "string", default: "300" },
            image: { type: "string" },
        },
    });
    if (values.help) {
        console.log(usage);
        return;
    }
    if (positionals.length < 2 || positionals.length > 3) throw new Error(usage);
    const [caseFile, checkoutPath, outputRoot = ".artifacts/eval"] = positionals;
    const timeout = Number(values["timeout-seconds"]) * 1000;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
        throw new Error("--timeout-seconds must specify a positive timeout within the system timer range.");
    }

    await useProjectGateway();
    const checkout = await realpath(checkoutPath);
    const input = await realpath(caseFile);
    if (inCheckout(checkout, input)) throw new Error("Place the case JSON outside the checkout.");
    const task = instanceSchema.parse(JSON.parse(await readFile(input, "utf8")));
    const output = resolve(outputRoot);
    if (inCheckout(checkout, output)) throw new Error("Place the evaluation output outside the checkout.");
    await mkdir(output, { recursive: true });
    const outputDirectory = await realpath(output);
    if (inCheckout(checkout, outputDirectory)) throw new Error("Place the evaluation output outside the checkout.");
    const runDirectory = await mkdtemp(join(outputDirectory, "run-"));
    console.log(runDirectory);

    const interrupted = new AbortController();
    const interrupt = () => interrupted.abort();
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    try {
        await withDockerEval({
            checkout,
            baseCommit: task.base_commit,
            baseImage: task.image,
            image: values.image,
            signal: interrupted.signal,
        }, async environment => {
            const signal = AbortSignal.any([interrupted.signal, AbortSignal.timeout(timeout)]);
            const prompt = `Resolve the issue at /workspace. Use the tools and dependencies available locally. Leave your changes in the checkout.\n\n${task.problem_statement}`;
            const result = await runEvalCase(prompt, {
                environment,
                signal,
                traceSink: createJsonlTraceSink(join(runDirectory, "traces")),
            });

            const model = { instance_id: task.instance_id, model_name_or_path: result.model };
            await writeFile(join(runDirectory, "result.json"), JSON.stringify({
                ...model,
                attempt_id: result.attemptId,
                stop_reason: result.stop_reason,
                error: result.stop_reason === "model_error" ? String(result.error)
                    : result.stop_reason === "cancelled" ? String(signal.reason) : undefined,
            }, null, 2) + "\n", { mode: 0o600 });

            if (result.stop_reason === "model_error") throw result.error;
            if (result.stop_reason === "cancelled") throw signal.reason;

            // When the prediction file appears, it contains a complete JSON line.
            const pending = join(runDirectory, "predictions.tmp");
            await writeFile(pending, JSON.stringify({ ...model, model_patch: result.patch }) + "\n", { mode: 0o600 });
            await rename(pending, join(runDirectory, "predictions.jsonl"));
        });
    } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
    }
}

try {
    await main();
} catch (error) {
    console.error(String(error));
    process.exitCode = 1;
}
