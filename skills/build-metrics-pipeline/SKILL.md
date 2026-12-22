---
name: build-metrics-pipeline
description: Creates a Grepr metrics pipeline, which receives metrics from an agent such as the Datadog agent, rolls them up, and sends them to a metrics destination. Use when the user wants a new metrics pipeline, or wants anomaly rules on metrics no pipeline receives yet.
allowed-tools: Bash(grepr job:create), Bash(grepr job:get), Bash(grepr job:list), Bash(grepr integration:list), Bash(grepr dataset:list), Bash(grepr api), Bash(grepr --conf * job:create), Bash(grepr --conf * job:get), Bash(grepr --conf * job:list), Bash(grepr --conf * integration:list), Bash(grepr --conf * dataset:list), Bash(grepr --conf * api), Bash(jq), Bash(grepr docs:get), Bash(grepr --conf * docs:get), grepr:cli, grepr:anomaly-rules, grepr:dataset-commands
---

# Build a metrics pipeline

A metrics pipeline is one `template-operation` vertex on the built-in
`metrics-reducer-job-graph-template`. You write the template's input; the server builds the
graph. Like a Datadog agent pointed at a proxy, the agents keep sending as they do, the pipeline
rolls the points up to one per series per rollup, such as per minute, and the destination gets
the rollups.

Resolve the org config once and reuse it; see `grepr:cli`. Creating a pipeline starts it at once
(a Flink cluster that runs until the pipeline is deleted), so show the user the file and get a
yes first.

## 1. Gather what you can't look up

- The integration the agents send metrics to. Datadog is the one metrics vendor today, and the
  pipeline sends to Datadog through that same integration. The agents' settings are in
  `grepr docs:get doc://pipelines/metrics-pipelines/page.mdx`.
- A name: lowercase letters, digits and underscores, unique in the org.
- Whether to keep every raw point in a data lake dataset. Anomaly rules don't need it, but
  backfills and testing a rule on history do.

```bash
grepr integration:list --fields id,name,type
grepr dataset:list --fields id,name
grepr api v1/templates | jq -c '.items[] | select(.name == "metrics-reducer-job-graph-template" and .builtIn) | .id'
```

## 2. Write the pipeline file

`metrics-pipeline.json`, for Datadog agents into Datadog, keeping raw points in a lake:

```json
{
  "name": "prod_metrics",
  "execution": "ASYNCHRONOUS",
  "processing": "STREAMING",
  "jobGraph": {
    "vertices": [{
      "type": "template-operation",
      "name": "template_operation",
      "templateId": "<template-id>",
      "templateInputs": {
        "input": {
          "source": { "integrationId": "<integration-id>", "integrationType": "datadog" },
          "sinks": [{ "integrationId": "<integration-id>", "integrationType": "datadog" }],
          "datasetId": "<dataset-id>"
        }
      }
    }],
    "edges": []
  }
}
```

Optional fields, all with defaults that fit most users:

- `granularity`: the rollup interval, such as `"PT1M"`.
- `objectKeys`: the tags that make one object, `["host"]` by default; `["container_id"]` for
  containers. A rule names its own key with `per`.
- `anomalies`: anomaly rules; add them after creation with `grepr:anomaly-rules`.

## 3. Create and check it

```bash
grepr job:create metrics-pipeline.json -f raw
grepr job:get <job-id> --fields id,name,state
```

Wait for `RUNNING`. Points then reach the destination as rollups, one per series per rollup.

## With the Grepr MCP tools

`create_metrics_pipeline` takes `name`, `input` (the `templateInputs.input` object above) and
optional `teamIds`, and finds the template itself. `list_datasets` lists datasets;
`get_template` shows every input field.
