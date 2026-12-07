#!/usr/bin/env python3
"""Generate Shrimp predictions and grade them on the SWE-bench Lite test split."""

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from tempfile import mkdtemp


ROOT = Path(__file__).resolve().parents[1]
DATASET = "SWE-bench/SWE-bench_Lite"
SPLIT = "test"
DEFAULT_INSTANCE = "sympy__sympy-20590"


def positive_int(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("Enter a positive integer.")
    return number


def run_case(row, directory, timeout, image=None):
    directory.mkdir()
    checkout = directory / "checkout"
    case_file = directory / "case.json"
    # Shrimp uses these fields to generate a prediction.
    # SWE-bench reads the grading data from the dataset.
    fields = ("instance_id", "base_commit", "problem_statement")
    case_file.write_text(json.dumps({key: row[key] for key in fields}), encoding="utf-8")

    checkout_log = directory / "checkout.log"
    git = ["git", "-C", str(checkout)]
    try:
        with checkout_log.open("w", encoding="utf-8") as log:
            env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
            # Shrimp uses this clean checkout to make the container snapshot.
            commands = [
                ["git", "init", "-q", str(checkout)],
                git + ["fetch", "--depth=1", f"https://github.com/{row['repo']}.git", row["base_commit"]],
                git + ["checkout", "--quiet", "--detach", "FETCH_HEAD"],
            ]
            for command in commands:
                subprocess.run(command, check=True, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=300)
    except (OSError, subprocess.SubprocessError) as error:
        return {"status": "checkout_error", "error": str(error)}, None

    output = directory / "runs"
    stderr_path = directory / "shrimp.stderr.log"
    command = ["npm", "run", "--silent", "eval", "--", str(case_file), str(checkout), str(output),
               "--timeout-seconds", str(timeout)]
    # The `--image` flag selects the image for prediction generation.
    # SWE-bench selects the grading images.
    if image is not None:
        command.extend(["--image", image])
    result = {}
    try:
        with stderr_path.open("w", encoding="utf-8") as log:
            completed = subprocess.run(
                command,
                cwd=ROOT, stdout=subprocess.PIPE, stderr=log, text=True,
            )
        # Shrimp prints the run directory to stdout.
        # Read the prediction from that directory.
        run_directory = Path(completed.stdout.strip())
        if run_directory.is_absolute() and run_directory.parent == output:
            result["shrimp_run"] = str(run_directory)
        if completed.returncode:
            return {**result, "status": "generation_error", "exit_code": completed.returncode}, None
        if "shrimp_run" not in result:
            raise ValueError("Shrimp did not print a run directory.")
        prediction = json.loads((run_directory / "predictions.jsonl").read_text(encoding="utf-8"))
        if (
            prediction["instance_id"] != row["instance_id"]
            or not isinstance(prediction["model_name_or_path"], str)
            or not isinstance(prediction["model_patch"], str)
        ):
            raise ValueError("Shrimp returned an invalid prediction for this instance.")
    except (OSError, ValueError, KeyError, TypeError) as error:
        return {**result, "status": "generation_error", "error": str(error)}, None

    status = "prediction_ready" if prediction["model_patch"] else "empty_patch"
    return {**result, "status": status}, prediction


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--instance-id", nargs="+", help=f"Instance IDs. Default: {DEFAULT_INSTANCE}.")
    selection.add_argument("--limit", type=positive_int, help="Run the first N instances in the test split.")
    selection.add_argument("--all", action="store_true", help="Run the full test split.")
    parser.add_argument("--timeout-seconds", type=positive_int, default=300, help="Shrimp timeout per instance.")
    parser.add_argument("--image", help="Use this locally built Shrimp Docker image for generation.")
    parser.add_argument("--max-workers", type=positive_int, default=1, help="Parallel workers for official grading.")
    parser.add_argument("--output-root", type=Path, default=ROOT / ".artifacts" / "evals")
    args = parser.parse_args()

    from datasets import load_dataset

    dataset = load_dataset(DATASET, split=SPLIT)
    if args.all:
        rows = dataset
    elif args.limit is not None:
        rows = dataset.select(range(min(args.limit, len(dataset))))
    else:
        by_id = {row["instance_id"]: row for row in dataset}
        instance_ids = list(dict.fromkeys(args.instance_id or [DEFAULT_INSTANCE]))
        unknown = [instance_id for instance_id in instance_ids if instance_id not in by_id]
        if unknown:
            parser.error(f"Instances outside the Lite test split: {', '.join(unknown)}")
        rows = [by_id[instance_id] for instance_id in instance_ids]

    output_root = args.output_root.resolve()
    output_root.mkdir(parents=True, exist_ok=True)
    directory = Path(mkdtemp(prefix="lite-", dir=output_root))
    print(f"Run directory: {directory}", flush=True)
    predictions_path = directory / "predictions.jsonl"
    submitted = 0
    with predictions_path.open("w", encoding="utf-8", buffering=1) as predictions:
        with (directory / "generation.jsonl").open("w", encoding="utf-8", buffering=1) as generation:
            for index, row in enumerate(rows, start=1):
                instance_id = row["instance_id"]
                case_directory = directory / instance_id
                print(f"[{index}/{len(rows)}] {instance_id}", flush=True)
                result, prediction = run_case(row, case_directory, args.timeout_seconds, args.image)
                if prediction is not None:
                    predictions.write(json.dumps(prediction) + "\n")
                    submitted += 1
                generation.write(json.dumps({"instance_id": instance_id, **result}) + "\n")
                print(f"  {result['status']}", flush=True)

    if submitted == 0:
        print("Shrimp produced no predictions. See generation.jsonl.", file=sys.stderr)
        return 1

    # Use the new directory name as the run ID.
    # SWE-bench uses the run ID to find prior reports.
    command = [
        sys.executable, "-m", "swebench.harness.run_evaluation",
        "--dataset_name", DATASET, "--split", SPLIT, "--predictions_path", str(predictions_path),
        "--max_workers", str(args.max_workers), "--run_id", directory.name,
    ]
    if not args.all:
        command.extend(["--instance_ids", *(row["instance_id"] for row in rows)])
    print(f"Submit {submitted}/{len(rows)} predictions for grading.", flush=True)
    grading = subprocess.run(command, cwd=directory)
    return grading.returncode or int(submitted != len(rows))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
