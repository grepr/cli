---
description: Answer a question about data already stored in a Grepr dataset by running one ad-hoc analytical SQL query over it - arbitrary GROUP BY, COUNT DISTINCT, percentiles, cardinality over time, top-N by any tag or attribute. Submits a read-only analytics job, which runs on the SQL page's engine under a scan budget, and streams the result rows back to the terminal; nothing is written and no pipeline is changed. Use for "group by", "count distinct", "cardinality over time", "top N services", "how many X per Y", "ad-hoc SQL over the data lake", "analytics query". Not for reducing log volume (that is grepr:tune-reduction) and not for changing what a live pipeline emits (that is grepr:build-sql-transform).
allowed-tools: Bash(grepr query), Bash(grepr job:create), Bash(grepr sql:validate), Bash(grepr dataset:list), Bash(grepr dataset:get), Bash(grepr dataset:table-config), Bash(grepr job:list), Bash(grepr job:get), Bash(grepr docs:get), Bash(grepr --conf * query), Bash(grepr --conf * job:create), Bash(grepr --conf * sql:validate), Bash(grepr --conf * dataset:list), Bash(grepr --conf * dataset:get), Bash(grepr --conf * dataset:table-config), Bash(grepr --conf * job:list), Bash(grepr --conf * job:get), Bash(grepr --conf * docs:get), Bash(jq), Bash(date), Read, Write, grepr:cli, grepr:query, grepr:query-predicate, grepr:describe-pipeline, grepr:describe-datasets
---

# Analytical SQL over a dataset

`grepr query` returns rows. This skill answers questions *about* rows already
in the lake: how many distinct users per hour, which services produce the most
events, the p99 of a parsed duration, how a cardinality moves across a window.

There is no `grepr sql` command. You submit a job with `grepr job:create`. Two
kinds of job run SQL over a dataset, and their cost differs by orders of
magnitude:

| Job | Source vertex | Runs on | Stops at |
|-----|---------------|---------|----------|
| **Analytics job** (use this) | `analytics-source` | the SQL page's engine | its `scanBudgetBytes` |
| Flink SQL job (fallback, section 5) | `<signal>-iceberg-table-source` -> `sql-operation` | a Flink batch job | nothing: it reads every row in the window |

On one customer's busy logs dataset, the same query over 15 minutes took 10
seconds as an analytics job and more than 30 minutes as a Flink SQL job. Use
the analytics job. Build a Flink SQL job only when section 5 says so, and only
after the user agrees.

Both jobs are **read-only**: no dataset write, no vendor sink, no pipeline
change.

## Not this skill

Two neighbours are easy to confuse, because both are things people call
"aggregating logs":

- **Reducing log volume** on a pipeline is `grepr:tune-reduction`. That is the
  reducer collapsing repeated lines into patterns for every customer log, and it
  is the product's normal behaviour, not a query.
- **Changing what a live pipeline emits** with SQL is
  `grepr:build-sql-transform`. That writes to production.

This skill only reads what is already stored and hands back the answer.

## 1. Ask for the scope and the fields

A logs dataset holds **heterogeneous schemas**. Many services, teams, and log
formats share one table, and no two of them carry the same attribute paths.
Nothing in a result says which of them you aggregated, so an unscoped query
blends them into one confident number.

Do not derive the query from the data. Get it from the user:

- **Scope.** Which service, team, or environment the question is about. Without
  one, the answer silently spans everything in the dataset.
- **The exact attribute path** to group or count on, for example
  `@message.workspace.id`. A path that is slightly wrong does not error: it
  reads as `NULL`, and the count comes back as 0 or quietly low.

Ask whenever either is missing. A scope is not required for the query to run,
so treat it as the user's decision rather than something to infer.

Sampling **confirms** a path the user gave you. It does not discover one. A
bounded sample of a heterogeneous table is not representative, so a field's
absence from a sample proves nothing about the dataset:

```bash
grepr query --dataset-id <id> --query "service:checkout" \
  --start <iso> --end <iso> --limit 200 -q -f raw -o sample.ndjson
```

`grepr query` scans the lake on the organization's query engine, so keep the
sample small and bounded.

## 2. Write the query

The query is Grepr SQL, the language of the SQL page. Read its reference before
writing anything non-trivial:

- `grepr docs:get doc://queries/sql/page.mdx`: tables, columns, joins, limits.
- `grepr docs:get doc://queries/analyze/page.mdx`: tag accessors and `@`
  attribute paths.
- `grepr docs:get doc://queries/analyze/functions/page.mdx`: every function.

The essentials:

- The query reads up to 4 **tables**. Each table is the dataset's logs
  (`logs_raw`) or spans (`spans_raw`) under an alias, with its own filter. The
  query selects `FROM` the alias. This skill covers logs and spans; for metrics,
  use the SQL page.
- A logs table has the columns `id`, `received_timestamp`, `event_timestamp`,
  `tags`, `attributes`, `message` and `severity`.
- A tag: `tags['service'][1]` (tags are arrays). An attribute: `@http.status_code`.
  With more than one table, qualify the attribute with the alias:
  `logs.@http.status_code`.
- Aggregates include `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `COUNT(DISTINCT ...)`,
  `APPROX_COUNT_DISTINCT` (cheaper to compute than an exact distinct count; it
  reads the same data) and
  `APPROX_PERCENTILE`. The functions reference also lists `VARIANT_SOME_*`
  functions; a query can't call them.
- The result's columns are whatever the `SELECT` names. There is no output
  contract to follow.

```sql
SELECT
  tags['service'][1] AS service,
  COUNT(*) AS logs,
  APPROX_COUNT_DISTINCT(tags['host'][1]) AS hosts,
  APPROX_PERCENTILE(CHAR_LENGTH(message), 0.99) AS p99_message_chars
FROM logs
GROUP BY 1
ORDER BY logs DESC
LIMIT 10
```

`grepr sql:validate` checks Flink SQL, not Grepr SQL. Don't use it here. A
syntax error fails as soon as the job starts, before it scans; an engine error
can still come after the scan.

## 3. Assemble and run

Save the query as `query.sql` and build the job with `jq`, so the SQL needs no
JSON escaping. Resolve `--conf` once and reuse it (see the `grepr:cli` skill).
Get the dataset id from `grepr dataset:list`, or from a pipeline's raw dataset
via `grepr:describe-pipeline`.

```bash
teams=$(grepr dataset:get <dataset-id> -f raw | jq -c '.teamIds // []') &&
jq -n --rawfile sql query.sql --argjson teams "$teams" \
  --arg dataset <dataset-id> --arg start <iso> --arg end <iso> \
  --arg filter_type datadog-query --arg scope "<scope>" '{
  name: "analytics_query", execution: "SYNCHRONOUS", processing: "BATCH",
  teamIds: $teams,
  jobGraph: {
    vertices: [
      {name: "source", type: "analytics-source", scanBudgetBytes: 10737418240,
       query: {type: "sql-analytics-query", sql: $sql, datasetId: $dataset,
               start: $start, end: $end, limit: 2500,
               tables: [{alias: "logs", table: "logs_raw",
                         filter: {type: $filter_type, query: $scope}}]}},
      {name: "sink", type: "variant-sync-sink"}],
    edges: ["source -> sink"]},
  tags: {}}' > job.json &&
grepr job:create job.json -f raw > result.ndjson &&
  jq -c 'select(.type == "variant_event") | .data' result.ndjson
```

Each result row is `{"type":"variant_event","data":{...},...}`; the query's
columns are under `data`.

**Only a run that exits 0 is an answer.** A failed run can still leave some
rows in `result.ndjson`; don't report those rows (the next run overwrites the
file). A run that prints `Stream error` is not an answer either, even when it
exits 0.

- `scope` is the table's search, written as in Log Explorer's search bar. Put
  the user's scope here (section 1); `""` reads the whole table.
- `filter_type` is the search's syntax: `datadog-query`, or `newrelic-query` for
  logs. Set it to match the scope. The two read the same words differently
  (`status:` is the severity in one and an attribute in the other), so a scope
  in the wrong syntax silently counts different logs.
- `start` and `end` are ISO-8601 instants, such as `2026-07-08T10:00:00Z`. Both
  ends are inclusive.
- `teamIds` copies the dataset's teams, as the SQL page does. Without them, a
  user whose job access comes only through a team is refused (403), even on
  that team's own dataset.
- The tables go inside `query`. The source vertex itself takes none.

## 4. Bound the scan

**Always set `scanBudgetBytes`.** Left out, it defaults to 1 TiB. Start at
10 GiB, as above. An administrator can cap it lower for the organization; a
budget above that cap is refused with `The scan budget cannot exceed N GiB, the
maximum set by your administrator.` Then set it to N GiB or just under; the
message rounds N. A job that scans past its budget fails with `Hit data scan
limit`. The budget is checked while the query runs, so a job can scan somewhat
past it before it stops.

**Don't quietly answer a narrower question.** Narrowing the window or the filter
to fit the budget changes what the query answers: an hour is not the day, and
distinct counts and percentiles don't add up across windows. Tell the user what
the narrower query answers, and raise the budget only with their agreement.

**`limit` is the most rows the result returns**, not the rows the query reads,
and a `LIMIT` in the query can only lower it. A result with exactly `limit`
rows may have been cut off: raise `limit` (to at most 250,000 by default), or sort and
`LIMIT` in the query.

**Cost comes from the window and from filters on indexed fields.**
`eventTimestamp` always prunes. For a logs table, to see what else prunes:

```bash
grepr dataset:table-config <dataset-id> -f compact \
  --fields effectiveSpec,promotedTags,promotedAttributes
```

It lists the partition fields and the indexed (promoted) tags and attributes;
only entries with `excluded: false` are indexed. A filter on an indexed tag or
attribute in the table filter prunes. In a `WHERE`, so does `=` or `IN` on an
indexed tag, and a comparison on an indexed attribute. A filter on anything else still filters, but reads every row
in the window, and an attribute filter decodes each row's whole attribute
payload. Prefer an indexed field, and always bound the window.

## 5. Fallback: a Flink SQL job

Build a Flink SQL job only when Grepr SQL can't express the question: the
analytics job is refused at once with a 400 that names a function or construct
Grepr SQL doesn't support, and the SQL page reference shows no rewrite. (A
subquery inside an expression, for example, can usually become a join or a
`WITH` query.)

No other failure is a reason for a Flink SQL job: not `Hit data scan limit`, a
timeout, a memory error, `Job failed`, a 403, or a 400 about a limit. Narrow the
window or the filter (section 4), simplify the query, or fix the request
instead. The CLI can print `Job failed: No additional information` without the
server's reason; that is not a reason either.

**Ask the user first.** Name the dataset, the window, and why the analytics job
can't do it, and say that a Flink SQL job has no scan limit: it reads every row
in the window and can run for tens of minutes on a busy dataset. Keep the window
to minutes, put the scope in the source predicate, and stop the job if it runs
much longer than you said it would.

The rest of this section describes that job:

```
<signal>-iceberg-table-source -> sql-operation -> <type>-sync-sink
```

### Pick the source and sink

The source, the `inputs` type, and the sink must agree. `inputs` maps a table
name to a type, and that name is what your SQL selects `FROM`; the sink must
match what the final statement emits.

| Signal | Source | `inputs` | SQL reads |
|--------|--------|----------|-----------|
| logs | `logs-iceberg-table-source` | `{"logs": "LOG_EVENT"}` | `FROM logs` |
| spans | `traces-iceberg-table-source` | `{"spans": "COMPLETE_SPAN"}` | `FROM spans` |

Metrics are not covered.

`VARIANT` output plus `variant-sync-sink` is the right pair for almost every
question, whatever the signal. A GROUP BY produces arbitrary columns, and
`VARIANT` is the only output type that accepts an arbitrary shape. Choose
`LOG_EVENT` with `logs-sync-sink`, or `COMPLETE_SPAN` with `spans-sync-sink`,
only when the result rows really are events or spans.

Every source takes `datasetId`, `query`, `start`, `end`, `limit`, `sortOrder`.
Resolve `--conf` once and reuse it (see the `grepr:cli` skill). Get the dataset
id from `grepr dataset:list`, or from a pipeline's raw dataset via
`grepr:describe-pipeline`.

### Write the statements

`statements` is an ordered list. Each has a `type`:

- `sql_view` + `tableName` stages an intermediate result that later statements
  select from. Use it the way you would a CTE.
- `sql_output` + `outputName` + `outputType` produces the stream that leaves the
  operation. `outputName` must be unique and **contain an underscore**.

Reading data, whatever the signal:

- a tag: `tags['service'][1]` (tags are arrays)
- an attribute: `VARIANT_VALUE(attributes, '$.a.b', 'STRING')`. The return type
  must be an exact Flink type keyword: `'INT'`, not `'INTEGER'`. A wrong type
  returns `NULL` with no error.

`LOG_EVENT` input columns are **lowercase**: `id`, `eventtimestamp`,
`receivedtimestamp`, `message`, `severity`, `tags`, `attributes`.

`COMPLETE_SPAN` column names differ from the span JSON you get back from
`grepr query`, so read the schema rather than the sample: `servicename`,
`instrumentationscope` (the JSON calls it `scope`), and lowercase
`tracesignature`, `duration`, `haserror`, `percentilebucket`, `crit_path_ns`,
`crit_path_pct`. Nested span fields keep camelCase: `span.operationName`,
`span.spanKind`, `span.durationNanos`. Read attributes from `span.attributes`
or `resource.attributes`; there is no `tags` map on a span.

The full row schemas are in
`grepr docs:get doc://transforms/sql-transform/data-types/page.mdx`.

#### The VARIANT output contract

A `VARIANT` output must select **exactly three columns, in this order, with
these camelCase names in backticks**. This is the highest-failure rule here, and
getting it wrong surfaces only as
`Failed to convert table <name> to VARIANT stream`:

```sql
SELECT
  MAX(receivedtimestamp) AS `receivedTimestamp`,
  MAX(eventtimestamp)    AS `eventTimestamp`,
  PARSE_JSON(JSON_OBJECT(
    'bucket'         VALUE DATE_FORMAT(eventtimestamp, 'yyyy-MM-dd HH:00'),
    'distinct_users' VALUE COUNT(DISTINCT VARIANT_VALUE(attributes, '$.user.id', 'STRING')),
    'events'         VALUE COUNT(*)
  )) AS `data`
FROM logs
GROUP BY DATE_FORMAT(eventtimestamp, 'yyyy-MM-dd HH:00')
```

Every result field goes inside the `JSON_OBJECT`; its keys become the returned
JSON. When a view has already aggregated the timestamps away, carry them
through the view (`MAX(eventtimestamp) AS ets`) and select them in the output.

**Do not mix `COUNT(DISTINCT ...)` with an ARRAY-returning UDF** such as
`GREPR_PERCENTILES` in one `GROUP BY`. The distinct forces a two-pass aggregate
and the second pass cannot `MIN` an `ARRAY`, so the job fails at plan time with
`Min aggregate function does not support type: 'ARRAY'`. Split them into two
statements, or two jobs.

#### A spans example

Same job shape, different source, `inputs`, and table name. Per-service latency
and error rate over a window:

```sql
SELECT
  MAX(receivedtimestamp) AS `receivedTimestamp`,
  MAX(eventtimestamp)    AS `eventTimestamp`,
  PARSE_JSON(JSON_OBJECT(
    'service' VALUE servicename,
    'spans'   VALUE COUNT(*),
    'errors'  VALUE SUM(CASE WHEN haserror THEN 1 ELSE 0 END),
    'p50'     VALUE GREPR_PERCENTILES(CAST(duration AS DOUBLE), 0.5, 0.99)[1],
    'p99'     VALUE GREPR_PERCENTILES(CAST(duration AS DOUBLE), 0.5, 0.99)[2]
  )) AS `data`
FROM spans
GROUP BY servicename
```

Ask for every percentile you need in one `GREPR_PERCENTILES` call and index the
result array; it returns them in the order requested.

Syntax-check each statement before submitting. `sql:validate` parses only; it
checks no columns, types, or output shape:

```bash
grepr sql:validate "$(cat statement.sql)"
```

### Assemble and run

```json
{
  "name": "hourly_cardinality",
  "execution": "SYNCHRONOUS",
  "processing": "BATCH",
  "teamIds": [],
  "jobGraph": {
    "vertices": [
      { "name": "source", "type": "logs-iceberg-table-source",
        "datasetId": "<dataset-id>",
        "query": { "type": "datadog-query", "query": "service:checkout" },
        "start": "2026-07-08T10:00:00Z", "end": "2026-07-08T10:15:00Z",
        "limit": -1, "sortOrder": "UNSORTED" },
      { "name": "agg", "type": "sql-operation",
        "inputs": { "logs": "LOG_EVENT" },
        "statements": [
          { "type": "sql_output", "outputName": "q_out",
            "outputType": "VARIANT", "sqlQuery": "<the SELECT>" }
        ] },
      { "name": "sink", "type": "variant-sync-sink" }
    ],
    "edges": ["source -> agg:logs", "agg:q_out -> sink"]
  }
}
```

Fill `teamIds` from the dataset, as in section 3.

```bash
grepr job:create job.json -f raw > result.ndjson
```

Each result row is `{"type":"variant_event","data":{...},...}`; your fields are
under `data`.

Three shapes that are easy to get wrong:

- `statements[].type` is `sql_view`, `sql_output`, or `sql_io`. Not `OUTPUT`.
- Edges name the port: `source -> agg:logs` matches the `inputs` key,
  `agg:q_out -> sink` matches `outputName`. A bare `agg -> sink` fails with
  `Output q_out not found in vertex agg`.
- `processing: BATCH` makes a plain `GROUP BY` legal. `STREAMING` would require
  a window TVF.

### Bound the source

**Set `limit: -1` on every Flink SQL job's source.** The source `limit` caps how many
rows reach your SQL, not how many rows come back, and the field is optional:
**leave it out and the API fills in `2500`**. A source vertex with no explicit
`limit` feeds 2500 rows into the aggregate and hands back a complete-looking
result with no error and no warning. That is the most common cause of a wrong
analytical answer.

**A limit does not make the query cheaper.** The plan scans, filters, and only
then truncates, so the limit cuts the stream feeding your SQL rather than the
read behind it. On one measured window the same query scanned roughly two
million rows whether the limit was 2500 or -1, while the answers differed by
35x. Cost comes from the time window and partition pruning (section 4), so
narrow those instead.

There is no ceiling by default, so `-1` is always available. If a deployment
sets one, exceeding it is an explicit error naming the number (`limit in a sync
query source cannot be more than <n>. Found <m>`), never a silent truncation.

Use a positive limit only when you deliberately want a bounded sample instead
of an exact answer. Then check that you got what you asked for, because
truncation is silent, and the check only works when the SQL counts every row
the source read:

- put all filtering in the **source predicate**, not in a SQL `WHERE`, so the
  scan and the aggregate see the same rows, and
- emit an unfiltered `COUNT(*)` as its own output field.

Sum that field across the returned rows. Equal to the limit means the scan was
cut short. A `WHERE` inside the SQL, or an output of only distinct counts,
makes the sum smaller than the rows scanned, so a truncated result passes the
check and reads as complete.

### What does not work in a Flink SQL job

- **`availableDatasets` is not implemented.** Setting it fails the job with
  `Dataset table registration not supported yet`. One source vertex per job, so
  there is no cross-dataset join today. To combine two datasets, run two jobs
  and join the NDJSON locally.
- **One source vertex per SQL operation** unless you are deliberately unioning
  compatible streams into separate `inputs` keys.
