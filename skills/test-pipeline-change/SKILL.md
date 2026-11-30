---
description: Safety harness that validates a pipeline patch before any production write — plans, shows a diff, drafts against live traffic, compares metrics, and gates apply on explicit user approval. Called by the intent skills (tune-reduction, tune-grok, change-exceptions, change-filtering, change-source, change-sink) after they emit a patch file; owns plan→draft→apply, draft-result interpretation, and drift/apply handling. Not normally invoked directly by users.
allowed-tools: Bash(grepr job:plan), Bash(grepr job:draft), Bash(grepr job:apply), Bash(grepr job:get), Bash(grepr query), Bash(grepr --conf * job:plan), Bash(grepr --conf * job:draft), Bash(grepr --conf * job:apply), Bash(grepr --conf * job:get), Bash(grepr --conf * query), Bash(jq), grepr:describe-pipeline, grepr:operations-reference
---

# Pipeline-change safety harness

Infrastructure called by intent skills, not a workflow users invoke directly.
An intent skill (`tune-reduction`, `tune-grok`, `change-exceptions`,
`change-filtering`, `change-source`, `change-sink`) emits a `JobPatch` file
and a `<JOB_ID>`, then hands them here. This skill plans the patch, drafts it
against live traffic, compares metrics, and gates production apply on explicit
approval — it owns the canonical plan→draft→apply workflow; other skills link
here rather than restate it.

Resolve the org config once and reuse it on every command — see the `grepr:cli`
skill. `grepr:describe-pipeline` owns the template check. For the full op
catalog and exact field names, see `grepr:operations-reference`.

## Inputs

The calling intent skill provides `<JOB_ID>` (the live job to edit) and a patch
file (prefer `patch-<short-tag>.json`). If you arrived without both, the
caller's logic is incomplete — bounce back to the intent skill; do not ask the
user for a patch. Use a unique filename per request/op so edits never clobber
each other — see "Files used/generated" in reference.md. Keep the patch, plan
and draft files once written; don't delete, move or rename them to tidy up. The
plan names its patch file, apply reads the plan, and the user reviews all three.

## Draft mechanics

`job:draft` sets `draftMode: true` on the template-operation vertex and submits
to `POST /v1/jobs/sync`. The server expands the template with the patched inputs
and runs a real ingest. The draft builds no production sinks. Each stage tags
the records it emits. Records are wrapped under `.data`, and the stage tag is at
`.data.tags["sink-source"][]`. Records arrive interleaved, so group by stage
tag, not stream order. The draft uses the same `templateInputs.input` shape as
`job:apply`, so what you test is what deploys. The draft cannot validate
external sink delivery (no vendor readback); see step 2.

## Workflow

### 1. Generate the plan

```bash
grepr job:plan --job-id <JOB_ID> --patch patch-<tag>.json -o plan-<tag>.json
```

Fetches the unresolved live job, applies the patch, and writes a plan recording
`baseVersion` (drift detection), `classification`, and
`patch`/`current`/`proposed`/`diff[]`. No production write happens here. If the
patch is malformed (wrong/missing op fields, a proposal leaving zero sources),
`job:plan` fails before writing.
Report the op-specific error verbatim to the caller and stop. See the
troubleshooting table in reference.md for specific failure messages.

A plan can also SUCCEED and change nothing: `0 change(s)` in the printed count
means the patch was well-formed but matched nothing (an empty `operations` array,
or ops whose target already holds the proposed value). Stop there and say so —
drafting it re-measures the pipeline you already have, and every stage looks
correct because nothing changed, which is indistinguishable from a verified fix.

### 2. Surface the sink/mixed limitation

```bash
jq -r '.classification' plan-<tag>.json
```

For `sink` or `mixed`, the draft cannot verify external delivery — there is no
readback from the destination vendor. Continue only as graph/upstream
verification and tell the user so explicitly:

> "This patch touches sink/data-lake output config (`<classification>`). The
> draft can verify graph/upstream behavior but cannot verify external delivery
> to the destination vendor."

For `transform` and `source`, continue normally.

### 3. Scan the diff for dangerous removals

The plan has no `warnings` field — inspect `diff[]` yourself.

```bash
jq -r '.diff[] | select(.kind=="remove") | .summary' plan-<tag>.json
```

Treat removal of a critical field as blocking until the user confirms — in
particular `maxLateEventTimestampDelta` disappearing from the pre-warehouse
filter (set-filter/clear-filter merge over the existing slot, so a query-only
edit should never drop it — if it does, the patch is wrong), or any
`- sources[...]` / `- sinks[...]` / `- edge ...` you did not intend. If a
removal is unexpected, stop and surface it before drafting.

### 4. Show the dry-run diff

```bash
grepr job:plan --job-id <JOB_ID> --patch patch-<tag>.json --dry-run
```

Prints a colored human-readable diff and writes nothing; show it to the user
before drafting. If it reports `0 change(s)`, the patch is a no-op — either the
change is already in place (surface as "already configured; no changes needed")
or it targets the wrong fields. Stop and surface this; never draft or apply a
no-op.

### 5. Run the draft

```bash
grepr job:draft plan-<tag>.json --max-duration-seconds 30 -o draft-<tag>.ndjson
```

Always use `-o` and always pass `--max-duration-seconds` to keep the draft
bounded. Never shell-redirect with `> draft.ndjson 2>&1` — that mixes status
logs into the record file and corrupts parsing; keep stderr separate from the
`-o` output. For the draft flags and tag-check commands, see reference.md.

**No live traffic? Draft against sample logs.** If the pipeline has little or no
traffic (a `grepr query` over its raw dataset returns ~0 records), the live
draft above returns heartbeat-only and verifies nothing. Instead give it a
deterministic input with `--sample-logs` (runs BATCH):

```bash
grepr job:draft plan-<tag>.json --sample-logs sample-<tag>.json --max-duration-seconds 60 -o draft-<tag>.ndjson
```

`--sample-logs` takes a JSON array (or NDJSON) of sample logs. Write **only the
content fields** — `message` (the log line), and optionally `tags`
(`{"<name>": ["<value>"]}`), `severity` (1-24, 9=INFO, defaulted to 9 when
omitted), and `attributes`. Do
**not** hand-write `id`, `eventTimestamp`, or `receivedTimestamp`; those are
internal fields the CLI fills in for you (a hand-written `id` is unnecessary and
inventing one is wrong). Make the sample messages representative of what the
patch acts on (e.g. lines the new grok/filter/reducer setting should match).
Example:

```json
[
  { "message": "GET /checkout 500 upstream timeout", "tags": { "service": ["checkout"] }, "severity": 17 },
  { "message": "GET /checkout 200 ok", "tags": { "service": ["checkout"] }, "severity": 9 }
]
```

### 6. Classify the draft result

A clean exit does not mean the change was verified. Decide which result you
actually got and say so — see the draft-result classification table in
reference.md (validated / heartbeat-only / inconclusive / all-untagged). Treat
"the command finished" and "the change is verified" as different states. If you
only got plan/diff success without a clean draft, say the plan is structurally
valid but live behavior was not verified. For heartbeat-only output, follow the
bounded retry budget in reference.md (confirm traffic, at most one longer rerun,
then report inconclusive) — do not loop over windows.

### 7. Compare metrics

Optionally baseline against the unpatched pipeline first:

```bash
grepr job:draft --job-id <JOB_ID> --max-duration-seconds 30 -o baseline-<tag>.ndjson
```

Most patches do not need a baseline — the per-stage tagging in the patched run
usually shows the change directly, and the no-plan baseline path can return
heartbeat-only if no traffic arrives. Pick the metric and improvement signal for
the patch op type from the per-op metrics table in reference.md. Always
sanity-check beyond the headline number: sample 5–10 records and read them by
eye, because a metric that improved while the output looks worse means the patch
is wrong. Present the comparison as a small table.

### 8. Gate on explicit approval

Do not write to production without an explicit "yes" from the user **this
turn** — approval from a previous interaction does not carry; re-confirm every
time. Present the patch (one line per op), the dry-run diff from step 4, the
metric comparison from step 7, and the impact statement:

> "Pipeline will redeploy. New logs after the redeploy lands are affected.
> Existing logs in the warehouse are not touched."

### 9. Apply

```bash
grepr job:apply plan-<tag>.json
```

`job:apply` refuses if the live job moved past `baseVersion` (drift) unless
`--force`, and retries transient 408/429/5xx with backoff (a 409 distinguishes
real drift, which is fatal, from a deploy still in flight). On drift, regenerate
the plan from step 1 against the new version and re-run — do not `--force`
automatically. Before a second apply (e.g. apply then revert), poll until the
job is back to `RUNNING`, since a follow-up apply while still `UPDATING` can
409:

```bash
grepr job:get <JOB_ID> -f raw | jq -r '.state'   # wait for RUNNING
```

### 10. Verify post-apply (when claiming live behavior)

Apply succeeding is not the same as the pipeline behaving as intended. Before
claiming post-change behavior: fetch the new version
(`grepr job:get <JOB_ID> -f raw | jq '{version, updatedAt}'`), confirm the
patched fields are present in `proposed`, and query only windows **after**
`updatedAt` (a straddling query is stale; restart logs are not proof of resumed
traffic). State precisely what you verified — *plan structurally valid* /
*draft produced expected records* / *apply succeeded* / *post-apply behavior
confirmed* are four different claims. Never say "fully validated" when only the
plan and diff succeeded.

## Resources

- `reference.md` has the draft-result classification, per-op metrics, draft
  flags and tag-check commands, troubleshooting table, parsing-hygiene rules,
  retry-budget detail, and file-naming conventions.
- `examples.md` has an end-to-end run on a template-backed job and ❌
  anti-pattern runs.
- `grepr:cli` — org config resolution (`--conf`).
- `grepr:describe-pipeline` has the pipeline summary and the template check.
- `grepr:operations-reference` — full op catalog and exact field names.
