---
name: anomaly-rules
description: Lists, writes, checks, tests on history and deletes the anomaly rules of a Grepr metrics pipeline, including their notify, send-raw and backfill actions. Use when the user wants an alert, monitor or anomaly rule on metrics, like a Datadog monitor or a Prometheus alerting rule, or asks why a rule did or didn't fire in the past.
allowed-tools: Bash(grepr rule:list), Bash(grepr rule:get), Bash(grepr rule:check), Bash(grepr rule:set), Bash(grepr rule:delete), Bash(grepr rule:test), Bash(grepr notification-target:list), Bash(grepr job:list), Bash(grepr --conf * rule:list), Bash(grepr --conf * rule:get), Bash(grepr --conf * rule:check), Bash(grepr --conf * rule:set), Bash(grepr --conf * rule:delete), Bash(grepr --conf * rule:test), Bash(grepr --conf * notification-target:list), Bash(grepr --conf * job:list), Bash(grepr docs:get), Bash(grepr --conf * docs:get), Bash(jq), grepr:cli, grepr:anomalies, grepr:build-metrics-pipeline
---

# Anomaly rules

An anomaly rule is a metrics pipeline's monitor. It reads one or more metrics per _key_, such as
per host, and fires while its condition holds. An _episode_ is one key's anomaly: it
starts at the first firing and stays open for `anomalyDuration` after the last one, like
Prometheus's `keep_firing_for`. While an episode is open, the rule's actions run.

Resolve the org config once and reuse it; see `grepr:cli`. Find the pipeline's id with
`grepr job:list --fields id,name`. Saving a rule restarts the pipeline, so tell the user before
`rule:set` or `rule:delete`.

## The rule

`cpu-hot.json`: fire whenever a host's average CPU over the trailing five minutes is above 90%,
keep the episode open five minutes after the last firing, notify Slack, and send the host's
series raw while it's anomalous.

```json
{
  "name": "cpu-hot",
  "from": { "cpu": { "source": "system.cpu.user", "window": "PT5M", "aggregations": [{ "fn": "AVG", "as": "mean" }] } },
  "per": { "tags": ["host"] },
  "condition": "cpu.mean > 90",
  "anomalyDuration": "PT5M",
  "actions": [
    { "type": "hook", "target": "<notification-target-id>", "on": ["start", "end"] },
    { "type": "deaggregate" }
  ]
}
```

- `from` names each input. An input reads one metric (`source`), optionally `filters` and
  `groupBy`, over a `window` of whole rollups (one minute to 30 minutes), with `aggregations`:
  `SUM`, `AVG`, `MIN`, `MAX`, `LATEST`, `PERCENTILE` (`"args": [0.95]`) or `COUNT`.
- On a distribution, such as a request latency, `SUM`, `AVG`, `MIN`, `MAX` and `PERCENTILE` read
  its observations, and `COUNT` is how many there were; `COUNT` reads only distributions.
  `LATEST` reads series values, so it doesn't apply to a distribution, and one input can't have
  both `COUNT` and `LATEST`.
- `condition` reads `<input>.val`, or `<input>.<as>` for an aggregation with `as`, with
  comparisons, arithmetic, `AND` and `OR`: `requests.sum > 0 AND errors.val > 0.05 * requests.sum`.
- `per` sets the key, and every rule needs one: `{ "tags": ["host"] }`, or
  `{ "tags": ["env", "container_id"] }`. An input with `groupBy` set to some of those tags compares a key with
  its group, such as each container with its environment.
- `actions`: `hook` notifies a target (`notification-target:list` lists the ids); `deaggregate`
  sends the key's series raw; `backfillMetrics` and `backfillLogs` send the lead-up from the lake.
  No actions records episodes only.
- Optional: `newKeyDelay`, how long a new key waits before it can fire, such as `"PT10M"`, like
  Datadog's new group delay; `requireFullWindow`, like Datadog's option of that name.
- Optional: `onMissingData: "alert"`, like Datadog's option to notify when data is missing: a key
  that had a value and then reports nothing for its whole window opens a No data alert, which ends
  when the key reports again or after 4 hours. It needs one input with one aggregation, grouped by
  all of `per`'s tags.

A rule on a distribution: fire when a service's p95 request latency over five minutes is above
half a second, over at least 100 requests.

```json
{
  "name": "checkout-latency-p95",
  "from": { "latency": { "source": "http.server.request.duration", "window": "PT5M", "aggregations": [{ "fn": "PERCENTILE", "args": [0.95], "as": "p95" }, { "fn": "COUNT", "as": "requests" }] } },
  "per": { "tags": ["service"] },
  "condition": "latency.p95 > 0.5 AND latency.requests >= 100",
  "anomalyDuration": "PT10M",
  "actions": [{ "type": "hook", "target": "<notification-target-id>", "on": ["start", "end"] }]
}
```

To see every field: `grepr rule:get <job-id> <rule>` on an existing rule, or
`grepr docs:get doc://pipelines/metrics-pipelines/anomaly-rules/page.mdx`.

## Write, check and test

```bash
grepr rule:list <job-id>                       # the rules, with their actions
grepr rule:check <job-id> cpu-hot.json         # every problem, with its field path; an empty problems list means it passed
grepr rule:test <job-id> --file cpu-hot.json --last 6h   # when the draft would have fired; nothing is sent
grepr rule:set <job-id> cpu-hot.json           # adds it, or replaces the rule with its name
jq '.condition = "cpu.mean > 95"' cpu-hot.json | grepr rule:set <job-id> -   # - reads the rule from stdin
grepr rule:delete <job-id> cpu-hot
```

- Check, then test, then set.
  `rule:test` needs the pipeline's lake, and waits for the result; `--no-wait` returns the run.
- `rule:test` (and `test_anomaly_rule`) reads distribution metrics too. A percentile needs the
  range's points stored as t-digests: a run that fails with `DISTRIBUTION_SKETCHES_MISSING` read
  a range stored without them, so tell the user the test can't answer for that range. One that
  fails with `REPLAY_SPILL_LIMIT_EXCEEDED` or `SCAN_BUDGET_EXCEEDED` read too much: try the
  `suggestedRange` in its error.
- `rule:set` and `rule:delete` keep the pipeline's other rules and settings, and save from the
  version they read. If someone else saved the pipeline in between, nothing is saved and the
  command says so: run it again. Don't retry in a loop.
- A save refuses `LATEST` on a distribution, `COUNT` on a gauge, rate or counter, and a metric of a
  type rules can't read yet; `rule:check` says the same. A metric the pipeline's lake has no type
  for yet is saved, and `rule:set` prints `warnings` that say so: tell the user.
- To edit a rule: `rule:get <job-id> <rule> -o cpu-hot.json`, edit, check, `rule:set`. Renaming a
  rule is a new rule: its history starts over.

## With the Grepr MCP tools

`list_anomaly_rules`, `check_anomaly_rule`, `upsert_anomaly_rule`, `delete_anomaly_rule`,
`test_anomaly_rule` (then `get_anomaly_rule_test` until the run has `finishedAt`), and
`list_notification_targets`. Each takes the pipeline's `jobId`. A 409 from a write means the
pipeline changed: list the rules again and redo the change.
