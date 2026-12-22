---
description: Manage Grepr jobs and pipelines. List, view, create, update, and delete jobs/pipelines.
allowed-tools: Bash(grepr job:*), Read(job-list.md), Read(job-get.md), Read(job-create.md), Read(job-update.md), Read(job-delete.md)
trigger-keywords: ["list pipelines", "create pipeline", "update job", "delete job", "view job configuration", "manage grepr jobs"]
---

# Job Management Commands

Use these commands to manage Grepr jobs and pipelines.

## Prerequisites

Verify CLI access:
```bash
grepr config:list
```

If this fails, ask the user to provide `--org-name` or `--conf` options.

## Quick Reference

| Command | Purpose | Reference |
|---------|---------|-----------|
| `grepr job:list` | List jobs with optional filters | [job-list.md](job-list.md) |
| `grepr job:get <id>` | Get job configuration | [job-get.md](job-get.md) |
| `grepr job:create <file>` | Create a new job from a JSON file | [job-create.md](job-create.md) |
| `grepr job:update <id> <file>` | Update existing job from a JSON file | [job-update.md](job-update.md) |
| `grepr job:delete <id>` | Delete a job | [job-delete.md](job-delete.md) |

## General Usage Notes

- Output is one JSON object per line: parse with `jq -c .`, never `jq '.[]'`. The `grepr:cli`
  skill has the other output conventions (`-f`, `--fields`, `-o`).
- Use `--debug` for verbose troubleshooting output
- Use `--quiet` to reduce noise where available

## Common Workflows

### List running pipelines
```bash
grepr job:list --state RUNNING --fields id,name,state,processing
```

### Get pipeline configuration
```bash
grepr job:get <job-id> -f compact
```

### Create a job
The job definition (name, jobGraph, etc.) lives in the JSON file; it's passed as a positional argument.
```bash
grepr job:create job-config.json
```
To create a log pipeline, follow `grepr:build-pipeline`; a metrics pipeline,
`grepr:build-metrics-pipeline`. A pipeline job graph is one `template-operation`
vertex, and `job:create` starts the pipeline at once. A metrics pipeline's
anomaly rules change with `grepr:anomaly-rules`, not `job:update`.

### Update a pipeline
Change a pipeline with an intent skill and `grepr:test-pipeline-change`
(`job:plan` / `job:draft` / `job:apply`). Use `job:update` only when the user
explicitly asks for a manual full update. Get the job without `--resolved` to
capture `version` for `fromVersion`, edit a request-specific file, then push it
back. Keep the single `template-operation` vertex and edit only its
`templateInputs.input`.
```bash
grepr job:get <job-id> --quiet -o updated-config-<tag>.json
# ... edit updated-config-<tag>.json ...
grepr job:update <job-id> updated-config-<tag>.json
```

### Delete a pipeline
```bash
grepr job:delete <job-id>
```

## Command Details

For detailed documentation on each command, see the individual reference files listed above.
