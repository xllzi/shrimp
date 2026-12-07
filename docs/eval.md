# Eval layer

The eval runner calls `agentLoop` once per instance with fresh state. The host handles model requests, credentials, and run artifacts.

## How eval runs tools in Docker

`withDockerEval` creates a container for each instance. The eval runner checks that the source checkout is clean and at `base_commit`. It copies a shallow Git snapshot into the container with `docker cp`. The worker checks out `base_commit` in `/workspace`. The container has its own writable file system, with no network or host mounts. [Docker setup](../src/eval/docker.ts)

```mermaid
sequenceDiagram
    participant Eval as Eval runner on the host
    participant Agent as agentLoop on the host
    participant Worker as Worker in the container
    Note over Eval: Start npm run eval
    Eval->>Worker: docker create, docker cp, docker start -ai
    Eval->>Worker: Send setup through Docker stdin
    Worker-->>Eval: Reply when /workspace is ready
    Eval->>Agent: Pass the prompt and container tool executor
    loop Each tool call from the model
        Agent->>Eval: executeTool(call)
        Eval->>Worker: Send a JSON request through Docker stdin
        Worker->>Worker: runTool(call, state)
        Worker-->>Eval: Send a JSON reply through Docker stdout
        Eval-->>Agent: Return the tool result
        Agent->>Agent: Add the result to the message history
    end
    Agent-->>Eval: Return the stop reason
    opt The agent loop completes successfully
        Eval->>Worker: Request the patch for base_commit
        Worker-->>Eval: Return the Git patch
        Eval->>Eval: Write predictions.jsonl
    end
    Eval->>Worker: Run docker rm -f in finally
```

`runEvalCase` passes `environment.executeTool` and `allowAllPermissionCheck` to `agentLoop`. The permission check skips approval prompts for the container tools. The worker uses the tool registry to call the handler. The handler checks the tool arguments. The worker keeps file hashes across calls, so `edit_file` can use the hash from `read_file`. [Eval runner](../src/eval/runner.ts) · [Worker](../src/eval/worker.ts)

`docker start -ai` attaches the Docker client to the worker. Docker forwards the client `stdin` to the worker `stdin` and the worker `stdout` to the client `stdout`. The eval runner sends one JSON request per line and waits for a reply. [Request and reply](../src/eval/docker.ts)

This request runs `pwd` in the container. The model supplies `<tool-call-id>`.

```json
{"type":"tool","call":{"id":"<tool-call-id>","name":"bash","arguments":{"command":"pwd"}}}
```

The worker sends this reply through `stdout`. `agentLoop` adds the tool result to the message history for the next model request.

```json
{"value":{"status":"completed","output":"/workspace\n"}}
```

The worker stages the changes in a temporary Git index. `git diff` compares the index with `base_commit`, so the patch includes new files. The eval runner saves the patch on the host. The `finally` block in `withDockerEval` removes the container after success, failure, or cancellation. [Patch collection](../src/eval/checkout.ts)

## Run one instance

Use a clean checkout at the dataset row's `base_commit`. Save `instance_id`, `base_commit`, and `problem_statement` in a JSON file outside the checkout. For benchmark runs, keep the reference patches and grading data in the evaluator environment.

```bash
npm run eval -- ./case.json /tmp/swe-checkout
```

Set `image` in the case JSON to the official instance image to build a derived worker image. For a case without `image`, the runner builds `shrimp-eval:local` with Node.js, Bash, Git, and Python. Use `--image` to select a locally built worker image. Use `--timeout-seconds` to change the five-minute limit that starts after container setup.

The runner uses Shrimp's current model and `.env`. When `.env` sets an Anthropic base URL and a key or token, the eval process takes the gateway, credentials, and custom headers from that file.

Each invocation prints a new directory under `.artifacts/eval`. Pass an optional third path to choose another output root outside the checkout.

- `predictions.jsonl` contains one SWE-bench prediction with `instance_id`, `model_name_or_path`, and `model_patch`. A completed run with no edits produces an empty patch.
- `result.json` records the stop reason, `shrimp_commit`, `shrimp_dirty`, `worker_image_id`, and `timeout_seconds`. The runner writes the result even when container preparation fails. A failed run records an `error` and `failure_stage`.
- If the agent starts, `result.json` links the instance to its `attempt_id`. Use that ID to find `traces/<attempt_id>.jsonl`. The command exits with a failure status on a model error or cancellation.

## Run SWE-bench Lite

The Lite script reads each instance's `image` from the dataset. The eval runner uses it to build the `swebench` target, and Docker caches the build layers. The worker uses the existing `testbed` Conda environment. `/testbed` points to the clean checkout in `/workspace`, so editable installs and tool calls see the same files.

```bash
python scripts/swebench_lite.py --instance-id sympy__sympy-20590
```

Use `--image` to override the image for prediction generation. Rebuild a prebuilt worker image when the tool interface changes. The SWE-bench evaluator selects its own grading image.

```bash
docker build --load --target swebench \
  --build-arg SWEBENCH_IMAGE=swebench/sweb.eval.x86_64.sympy_1776_sympy-20590:latest \
  --tag shrimp-eval:sympy-20590 --file src/eval/Dockerfile .

python scripts/swebench_lite.py --instance-id sympy__sympy-20590 \
  --image shrimp-eval:sympy-20590
```

## Grade a SWE-bench Lite prediction

Pass the prediction file to the Docker evaluator with a fresh run ID for each grading run. See the [official evaluation guide](https://www.swebench.com/SWE-bench/guides/evaluation/).

```bash
python -m swebench.harness.run_evaluation \
  --dataset_name princeton-nlp/SWE-bench_Lite \
  --split test \
  --predictions_path "$prediction_file" \
  --instance_ids "$instance_id" \
  --max_workers 1 \
  --run_id "$run_id"
```
