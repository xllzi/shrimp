import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const CONTAINER_SNAPSHOT = "/tmp/shrimp-base.git";

async function git(args: string[], { cwd, signal, env = process.env }: {
    cwd?: string;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
} = {}): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
        cwd, signal, env, encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
}

export async function readCheckoutVersion(cwd: string) {
    const status = await git([
        "--no-optional-locks", "-c", "core.fsmonitor=false",
        "status", "--porcelain=v2", "--branch", "--untracked-files=normal",
    ], { cwd }).catch(() => "");
    const [head, ...entries] = status.trimEnd().split("\n");
    const commit = /^# branch\.oid ([a-f0-9]+)$/.exec(head)?.[1] ?? null;
    return { shrimp_commit: commit, shrimp_dirty: commit === null ? null : entries.some(line => !line.startsWith("# ")) };
}

export async function snapshotCheckout(checkout: string, baseCommit: string, snapshot: string, signal: AbortSignal) {
    const options = { cwd: checkout, signal };
    const prefix = await git(["rev-parse", "--show-prefix"], options);
    if (prefix.trimEnd()) throw new Error("Evaluation must start at the checkout root.");
    const head = (await git(["rev-parse", "HEAD"], options)).trimEnd();
    if (head !== baseCommit) throw new Error(`Expected checkout at ${baseCommit}, found ${head}.`);
    const status = await git(["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=all"], options);
    if (status) throw new Error("Evaluation requires a clean checkout.");

    // Export just the base revision, even when the source is a shallow clone or linked worktree.
    const objectFormat = (await git(["rev-parse", "--show-object-format"], options)).trimEnd();
    await git(["init", "--quiet", "--bare", "--template=", "--shared=0644", `--object-format=${objectFormat}`, snapshot], { signal });
    await git(["fetch", "--quiet", "--depth=1", "--no-tags", "--no-write-fetch-head", "--", checkout, `${head}:refs/heads/base`], { cwd: snapshot, signal });
    await git(["symbolic-ref", "HEAD", "refs/heads/base"], { cwd: snapshot, signal });
}

export async function prepareContainerCheckout(baseCommit: string) {
    // docker cp places the snapshot in the container as root. Clone it into the worker's writable workspace.
    await git(["-c", `safe.directory=${CONTAINER_SNAPSHOT}`, "clone", "--quiet", "--no-local", "--no-checkout", "--", CONTAINER_SNAPSHOT, "."]);
    await git(["checkout", "--quiet", "--detach", baseCommit]);
    await git(["remote", "remove", "origin"]);
}

export async function collectPatch(baseCommit: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "shrimp-eval-index-"));
    const index = join(directory, "index");
    try {
        // Stage in a copy so the snapshot includes new files and preserves the checkout's index.
        const currentIndex = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
        const env = { ...process.env, GIT_INDEX_FILE: index };
        try {
            await copyFile(currentIndex.replace(/\r?\n$/, ""), index);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            await git(["read-tree", "HEAD"], { env });
        }
        await git(["add", "-A"], { env });
        return await git([
            "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-color",
            "--src-prefix=a/", "--dst-prefix=b/", baseCommit, "--",
        ], { env });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}
