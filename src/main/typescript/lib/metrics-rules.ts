/**
 * A metrics pipeline's anomaly rules, read from and written into its template input the way the UI
 * writes them: the rule is added, replaced or removed by name, the rest of the pipeline is kept,
 * and the pipeline is saved from the version that was read.
 */
import type {
  SchemaAnomalyConfig, SchemaAnomalyRuleCheckRequest, SchemaReadJob, SchemaTemplate, SchemaUpdateJob,
} from '../openapi/openApiTypes.js';
import { findTemplateOperation } from './job-patch.js';

export const METRICS_TEMPLATE_NAME = 'metrics-reducer-job-graph-template';

/** What a save the server refused with 409 says: another edit saved the pipeline in between. */
export const CONCURRENT_EDIT =
  'The pipeline changed since it was read, so nothing was saved. Re-read it with grepr rule:list and try again.';

/** A rule as JSON: an AnomalyConfig, kept as written so no field is lost or added on the way. */
export type RuleJson = Record<string, unknown> & { name: string };

/** A rule as the pipeline stores it, which may have no name: kept as it is when another rule is saved. */
export type StoredRule = Record<string, unknown>;

/** How a stored rule without a name is shown. */
export const UNNAMED_RULE = '(unnamed)';

export interface MetricsPipeline {
  job: SchemaReadJob;
  /** The template's input: under `templateInputs.input`, or the template inputs themselves. */
  input: Record<string, unknown>;
}

/** The reads a metrics pipeline needs; the API client has them. */
export interface MetricsPipelineReader {
  getJob(id: string): Promise<SchemaReadJob | undefined>;
  getTemplate(id: string): Promise<SchemaTemplate>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isRule(value: unknown): value is RuleJson {
  return isObject(value) && typeof value.name === 'string' && value.name.trim() !== '';
}

/**
 * Reads the job, which must be a metrics pipeline: one template vertex, on the metrics template.
 *
 * @throws when the job is missing or isn't a metrics pipeline
 */
export async function loadMetricsPipeline(client: MetricsPipelineReader, jobId: string): Promise<MetricsPipeline> {
  const job = await client.getJob(jobId);
  if (job === undefined) throw new Error(`Pipeline ${jobId} not found`);
  const notMetrics = new Error(`Pipeline ${jobId} isn't a metrics pipeline; only a metrics pipeline has anomaly rules.`);
  if (job.jobGraph.vertices.filter(vertex => vertex.type === 'template-operation').length !== 1) throw notMetrics;
  const vertex = findTemplateOperation(job);
  const inputs = vertex.templateInputs;
  if (!('templateId' in vertex) || !isObject(inputs)) throw notMetrics;
  const template = await client.getTemplate(vertex.templateId);
  if (template.name !== METRICS_TEMPLATE_NAME) throw notMetrics;
  const inner = inputs['input'];
  return { job, input: isObject(inner) ? inner : inputs };
}

export function rulesOf(input: Record<string, unknown>): StoredRule[] {
  const rules = input['anomalies'];
  return Array.isArray(rules) ? rules.filter(isObject) : [];
}

/** The rules with this one in place of the rule with its name, or added after the others. */
export function upsertRule(rules: StoredRule[], rule: RuleJson): { rules: StoredRule[]; result: 'added' | 'replaced' } {
  const index = rules.findIndex(existing => existing['name'] === rule.name);
  if (index < 0) return { rules: [...rules, rule], result: 'added' };
  return { rules: rules.map((existing, i) => (i === index ? rule : existing)), result: 'replaced' };
}

/** @throws when the pipeline has no rule of this name */
export function removeRule(rules: StoredRule[], name: string): StoredRule[] {
  if (!rules.some(rule => rule['name'] === name)) {
    throw new Error(`The pipeline has no rule named ${name}; grepr rule:list <job-id> lists them.`);
  }
  return rules.filter(rule => rule['name'] !== name);
}

/** The template input with these rules in place of its own. */
export function inputWithRules(input: Record<string, unknown>, rules: StoredRule[]): Record<string, unknown> {
  const rest = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'anomalies'));
  return rules.length === 0 ? rest : { ...rest, anomalies: rules };
}

/** The update that saves the pipeline with these rules, from the version that was read. */
export function updateWithRules(pipeline: MetricsPipeline, rules: StoredRule[]): SchemaUpdateJob {
  const { job } = pipeline;
  const jobGraph = structuredClone(job.jobGraph);
  const vertex = findTemplateOperation({ jobGraph });
  const input = inputWithRules(pipeline.input, rules);
  if (vertex.templateInputs !== undefined && isObject(vertex.templateInputs['input'])) {
    vertex.templateInputs['input'] = input;
  } else {
    vertex.templateInputs = input;
  }
  return {
    fromVersion: job.version,
    jobGraph,
    desiredState: job.desiredState,
    teamIds: job.teamIds,
  };
}

/** The check request for a rule on this pipeline, against its window and teams, as the UI sends it. */
export function checkRequest(pipeline: MetricsPipeline, rule: RuleJson): SchemaAnomalyRuleCheckRequest {
  const { input } = pipeline;
  const granularity = input['granularity'];
  const datasetId = input['datasetId'];
  return {
    // The rule as written: the check reports a missing or misspelled field as a problem.
    rule: rule as SchemaAnomalyConfig,
    reducerWindow: typeof granularity === 'string' ? granularity : undefined,
    // A pipeline whose late window the editor can't state leaves the raw-point floor to its save.
    releaseFloorAtSave: input['graphOverrides'] != null || input['lateMetrics'] != null,
    teamIds: pipeline.job.teamIds,
    // The lake whose stored metric types the check reads, as the save does; a blank id is no lake.
    datasetId: typeof datasetId === 'string' && datasetId.trim() !== '' ? datasetId : undefined,
  };
}

/**
 * The input a test runs: the pipeline's, with a draft in place of the saved rule of its name, or
 * added as a new one.
 *
 * @throws when there is no draft and the pipeline has no rule of this name
 */
export function testInput(pipeline: MetricsPipeline, ruleName: string, draft?: RuleJson): Record<string, unknown> {
  const rules = rulesOf(pipeline.input);
  if (draft !== undefined) return inputWithRules(pipeline.input, upsertRule(rules, draft).rules);
  if (!rules.some(rule => rule['name'] === ruleName)) {
    throw new Error(`The pipeline has no rule named ${ruleName}; pass --file to test a draft.`);
  }
  return pipeline.input;
}

/** A rule read from JSON text. @throws when it isn't a rule object with a name */
export function parseRule(text: string): RuleJson {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`The rule isn't valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRule(parsed)) throw new Error('The rule must be a JSON object with a name');
  return parsed;
}
