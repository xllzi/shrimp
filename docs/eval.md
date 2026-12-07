# Eval layer

The eval runner calls `agentLoop` once with fresh state. It takes the issue text and a clean checkout at `base_commit`. The model edits that checkout, and the runner captures the final Git patch against the starting commit. The checkout keeps the model's changes.

## Run one instance

Prepare a dedicated checkout at the dataset row's `base_commit` in the instance environment. Save `instance_id`, `base_commit`, and `problem_statement` in a JSON file outside the checkout. For benchmark runs, keep the reference patches and grading data in the evaluator environment.

```bash
npm run eval -- ./case.json /tmp/swe-checkout
```

The runner uses Shrimp's current model and `.env`. When `.env` sets an Anthropic base URL and a key or token, the eval process takes the gateway, credentials, and custom headers from that file. Tool calls that require approval are denied. The default timeout is five minutes. Set a different limit with `--timeout-seconds`.

Each invocation prints a new directory under `.artifacts/eval`. Pass an optional third path to choose another output root outside the checkout.

- `predictions.jsonl` contains one SWE-bench prediction with `instance_id`, `model_name_or_path`, and `model_patch`. A completed run with no edits produces an empty patch.
- `result.json` records the stop reason and links the instance to its `attempt_id`. Use that ID to find `traces/<attempt_id>.jsonl`.
- Model errors and cancellations exit with a failure status and retain the trace and result record.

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
