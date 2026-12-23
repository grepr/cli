---
name: sql-analytics
description: Answers a question about data already stored in a Grepr dataset with one bounded analytical query - counts, error rates, top N, COUNT DISTINCT, percentiles, a time series. Runs through `grepr sql` or the Grepr MCP analytics tools; describe and check scan nothing, and one run scans under a byte budget. Use for "how many X per Y", "error rate by service", "top N", "count distinct", "p99", "over time". Not for raw rows (grepr:query), reducing log volume (grepr:tune-reduction) or changing a pipeline (grepr:build-sql-transform).
allowed-tools: Bash(grepr sql), Bash(grepr --conf * sql), Bash(grepr dataset:list), Bash(grepr dataset:table-config), Bash(grepr query), Bash(grepr docs:get), Bash(grepr --conf * dataset:list), Bash(grepr --conf * dataset:table-config), Bash(grepr --conf * query), Bash(grepr --conf * docs:get), Bash(jq), Bash(date), Read, Write, grepr:cli, grepr:query, grepr:query-predicate, grepr:describe-pipeline, grepr:describe-datasets
metadata:
  grepr-mcp: "true"
---

# Analytical queries over a dataset

`grepr query` returns rows. This skill answers questions *about* the rows already in the data lake,
such as how many errors each service logged, or the p99 of a duration. It runs one read-only query,
and nothing is written.

## Pick the route

Both routes call the same server and return the same answer.

| You have | Describe | Check (no scan) | Run (scans) |
|---|---|---|---|
| A shell with `grepr` (see `grepr:cli`) | `grepr sql --describe` | `grepr sql --check ...` | `grepr sql ...` |
| Only Grepr MCP | `analytics_describe` | `analytics_check` | `analytics_run` |

If `grepr sql` is an unknown command, the CLI is too old. Ask the user to upgrade with
`npm install -g @grepr/cli@latest`, or use the MCP tools if they're connected. If the MCP server
doesn't list `analytics_run`, say it's too old for this. Don't build a job by hand, and don't sample
raw events to estimate a count.

## 1. Pin down the question

Before running anything, establish these four things. Ask the user when one is missing.

- **Dataset.** `grepr sql --describe` or `analytics_describe {}` lists the datasets you can query.
- **Scope.** The service, team or environment the question is about. A logs dataset mixes many
  services, so a query without a scope blends them into one confident number.
- **Definition.** For example, "error" might mean `severity >= 17`. A rate needs its denominator:
  count errors and totals in the same query, and don't filter down to errors first.
- **Field path.** A wrong attribute path doesn't fail; it reads as NULL, so the count comes out 0
  or quietly low. Sampling with `grepr query` can confirm a path the user gave you, but a sample
  can't prove a field is absent.

## 2. Discover without scanning

```bash
grepr sql --describe                                       # datasets
grepr sql --describe --dataset-id <id>                     # tables, aliases, limits
grepr sql --describe --dataset-id <id> --table logs_raw --prefix sev   # fields
grepr sql --describe --dataset-id <id> --section functions --prefix approx
```

Over MCP, pass the same fields to `analytics_describe`, for example
`{"datasetId": "<id>", "table": "logs_raw"}`. Pages hold 25 entries (`--limit` or `limit` up to
100). While `truncated` is true, call again with `offset` set to `nextOffset`.

## 3. Write the query

Grepr SQL is the language of the SQL page. Its references are `grepr docs:get
doc://queries/sql/page.mdx` and `doc://queries/analyze/functions/page.mdx`.

- **Tables and aliases.** A request reads one dataset. With no `tables`, the query reads `logs_raw`
  as `logs`. Otherwise give 1 to 4 bindings of `{alias, table, filter}`; describe suggests an alias
  per table (logs, spans, events, points, series). Select `FROM` the alias.
- **Scope goes in the binding's filter, not in SQL:**
  `{"type": "datadog-query", "query": "service:checkout"}`, or `newrelic-query` for logs. Build it
  with `grepr:query-predicate`. Filters on indexed fields prune the scan.
- **Columns.** A tag is `tags['service'][1]` (tags are arrays). An attribute is `@http.status_code`,
  qualified by the alias when there are two tables. The logs columns are `id`,
  `received_timestamp`, `event_timestamp`, `tags`, `attributes`, `message` and `severity`.
- **Aliases.** Avoid reserved SQL words such as `count`, `value`, `min`, `max`, `sum`, `date` or
  `year` as bare `AS` aliases (use names like `cnt`, `total` or `errors`; describe with
  `--dataset-id <id> --section reservedWords` or `{"datasetId": "<id>", "section": "reservedWords"}`
  lists them).
- **Time series.** `TIME_BUCKET($__bucket, event_timestamp) AS window_start` with `GROUP BY` buckets
  at the Auto width the server picks for the range. Return time buckets as timestamps
  (`FLOOR`/`TIME_BUCKET`); don't wrap them in `DATE_FORMAT`. Results already come back as ISO-8601
  UTC, and a formatted bucket can't be charted.
- **Builder queries.** An Analyze explorer draft can be sent as-is under `builder`, with `table`
  naming what it reads. Check returns the Grepr SQL it runs as.

```json
{
  "datasetId": "<id>", "last": "6h",
  "tables": [{"alias": "logs", "table": "logs_raw",
              "filter": {"type": "datadog-query", "query": "env:prod"}}],
  "sql": "SELECT tags['service'][1] AS service, SUM(CASE WHEN severity >= 17 THEN 1 ELSE 0 END) AS errors, COUNT(*) AS total FROM logs GROUP BY service ORDER BY errors DESC LIMIT 10"
}
```

This example answers a top-10 question; its `LIMIT 10` would cut a question about every service.
For all groups, leave out `LIMIT` and read `summary.truncated`.

On the CLI, put a request like this in a file and pass `--request file.json` (or `-` for stdin).
Flags such as `--last` override the file. A plain SQL query needs only
`grepr sql --dataset-id <id> --last 6h '<sql>'`.

## 4. Check, then run once

When you're unsure of the syntax, check first: `grepr sql ... --check`, or `analytics_check` with
the same arguments. Check returns `valid`, diagnostics that name the field to fix, and the exact
`start`, `end`, `maxRows` and `scanBudgetBytes` the run would use. To replay exactly, reuse that
`start` and `end` instead of `last`.

Then run it once. The lake bills by bytes scanned. **Never rerun a query on your own**, not to
retry it and not with a bigger budget.

| Limit | Default | Most |
|---|---|---|
| Range (`last`, or `start` and `end`) | 1 hour | 7 days |
| `maxRows` | 100 | 1,000 |
| `scanBudgetBytes` | 100 GiB | 1 TiB, or the organization's lower ceiling |
| Response | | 64 KiB of rows |
| Time | | 40 s |

Raise the budget, or widen the range, only with the user's agreement. A narrower range answers a
narrower question, so say so: an hour is not the day, and distinct counts and percentiles don't add
up across ranges. For a logs table, `grepr dataset:table-config <id> --fields
effectiveSpec,promotedTags,promotedAttributes` lists the fields that prune: the partition fields,
and the indexed tags and attributes marked `excluded: false`.

## 5. Read the result

The rows are the whole answer **only when `summary.jobState` is `FINISHED` and `summary.truncated`
is `false`**. Over MCP, anything else is an error result that still carries the rows and the
summary. On the CLI, it exits with status 1; status 0 means a complete run or a valid check.

| `summary` | Meaning | Next step |
|---|---|---|
| `FINISHED`, `ROW_LIMIT` | More rows than `maxRows` | For all groups, aggregate further or raise `maxRows`. Only for a top-N question, `ORDER BY ... LIMIT n`: its result is complete for that question alone |
| `FINISHED`, `RESPONSE_BYTES` | Rows past 64 KiB were left out | Select fewer or narrower columns |
| `SCANNED_MAX` | The scan reached its budget | Narrow the range or the filter; ask before raising the budget |
| `TIMED_OUT` | The run passed 40 s | Narrow the range or the grouping |
| `FAILED` | The engine refused the query | Read `message`, fix the query, check it |

A 400 names the limit or field to change, 403 is denied access, 404 is a missing dataset, and 503
means no room to run now: either your organization already has as many queries running as it may
(wait for one of yours to finish), or the server is busy. The message says which; wait for the
retry delay it gives.

**Never present an incomplete result as the total.** Two rows out of `maxRows: 2` is not "two
services". Name the cap and what's missing.

## 6. Report

Give the actual UTC `start` and `end`, the definition you used, the counts and any derived rates.
Say whether the result was complete, and if it wasn't, which limit cut it.
