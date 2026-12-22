---
name: anomalies
description: Reads the anomalies a Grepr metrics pipeline's rules found - what is anomalous now, how many episodes each rule started, and the episodes themselves, per key. Use when the user asks what is firing, what fired overnight, or what happened to a host or service.
allowed-tools: Bash(grepr anomaly:summary), Bash(grepr anomaly:history), Bash(grepr rule:list), Bash(grepr job:list), Bash(grepr --conf * anomaly:summary), Bash(grepr --conf * anomaly:history), Bash(grepr --conf * rule:list), Bash(grepr --conf * job:list), Bash(jq), grepr:cli, grepr:anomaly-rules
---

# Anomalies

An _episode_ is one key's anomaly under one rule, such as `cpu-hot` on `host:web-1`, from its
first firing until `anomalyDuration` after its last. Like Datadog's monitor status and event
history, there are two reads: what is going on now, and the episodes over a range. Times are the
data's times, not when the rule fired.

Resolve the org config once and reuse it; see `grepr:cli`. Find the pipeline's id with
`grepr job:list --fields id,name`.

## What is firing now, per rule

```bash
grepr anomaly:summary <job-id>
grepr anomaly:summary <job-id> --from 2026-12-18T00:00:00Z --to 2026-12-19T00:00:00Z
```

Per rule: `open`, the episodes open now; `started`, the episodes that started in the range by
data time (the past 24 hours by default); `notified` and `heldBack`, the episodes selected for
notification or held back by the rule's hourly cap, counted when the server decided, not messages
delivered; and the first few keys. `stoppedSince` set
means the pipeline isn't running, so nothing is checked.

## The episodes

```bash
grepr anomaly:history <job-id> --state open                       # every episode open now
grepr anomaly:history <job-id> --rule cpu-hot --key host:web-1    # one rule, keys containing this text
grepr anomaly:history <job-id> --from 2026-12-18T00:00:00Z -f raw -o episodes.json
```

Episodes come newest first, 50 a page by default (`--limit` up to 200). When the page has a
`nextCursor`, pass it as `--cursor` for the next page. Each episode has its `rule`, `key`,
`start`, `end` (none while open), the inputs' values when it fired, and its notifications.
`gaps` lists the times the pipeline couldn't check, when an episode can be missing.

To see why a rule fired, or didn't, read the rule with `grepr rule:list <job-id>`, and test it on
that range with `grepr:anomaly-rules`.

## With the Grepr MCP tools

`get_anomaly_summary` and `list_anomaly_episodes` take the pipeline's `jobId` and the same
filters: `from`, `to`, and for episodes `state`, `rule` (a list), `key`, `cursor` and `limit`.
