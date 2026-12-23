import { InvalidArgumentError, type Command } from 'commander';
import { readFile } from 'fs/promises';
import type { ICommand } from '../lib/command-registry.js';
import { createApiClient } from '../lib/api-client-factory.js';
import { ApiError } from '../lib/grepr-api-client.js';
import { defaultApiCommandIo } from './api-command.js';
import {
  integerOption, readAction, readCommand, writeReadOutput, type ReadOutputOptions,
} from '../lib/investigation-output.js';
import {
  CONCURRENT_EDIT, checkRequest, loadMetricsPipeline, parseRule, removeRule, rulesOf, testInput, updateWithRules,
  UNNAMED_RULE, upsertRule, type MetricsPipeline, type MetricsPipelineReader, type RuleJson, type StoredRule,
} from '../lib/metrics-rules.js';
import type { MergeConfiguration } from '../types.js';
import type {
  SchemaAnomalyRuleCheckRequest, SchemaAnomalyRuleCheckResponse, SchemaAnomalyRuleProblem, SchemaMetricsReducerTemplateInput, SchemaReadJob, SchemaRuleTestLimits, SchemaRuleTestRangeRequest,
  SchemaRuleTestRun, SchemaRuleTestRunRequest, SchemaUpdateJob,
} from '../openapi/openApiTypes.js';

/** The calls the rule commands make; the API client has them. */
export interface RuleClient extends MetricsPipelineReader {
  updateJob(id: string, job: SchemaUpdateJob): Promise<SchemaReadJob | undefined>;
  checkAnomalyRule(request: SchemaAnomalyRuleCheckRequest): Promise<SchemaAnomalyRuleCheckResponse>;
  getRuleTestLimits(): Promise<SchemaRuleTestLimits>;
  startRuleTest(request: SchemaRuleTestRunRequest): Promise<SchemaRuleTestRun>;
  getRuleTest(id: string): Promise<SchemaRuleTestRun>;
}

export interface RuleSaved {
  jobId: string;
  version: number | undefined;
  ruleName: string;
  result: 'added' | 'replaced' | 'removed';
  /** What the save took but the user should know: a metric the lake has no type for yet. */
  warnings?: SchemaAnomalyRuleProblem[];
}

/** Saves the pipeline with these rules from the version read; a 409 says to read it again. */
async function saveRules(client: RuleClient, pipeline: MetricsPipeline, rules: StoredRule[]): Promise<SchemaReadJob | undefined> {
  try {
    return await client.updateJob(pipeline.job.id, updateWithRules(pipeline, rules));
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) throw new Error(CONCURRENT_EDIT, { cause: error });
    throw error;
  }
}

export async function setRule(client: RuleClient, jobId: string, rule: RuleJson): Promise<RuleSaved> {
  const pipeline = await loadMetricsPipeline(client, jobId);
  const { rules, result } = upsertRule(rulesOf(pipeline.input), rule);
  const saved = await saveRules(client, pipeline, rules);
  const warnings = await saveWarnings(client, pipeline, rule);
  return { jobId, version: saved?.version, ruleName: rule.name, result, ...(warnings.length > 0 && { warnings }) };
}

/**
 * The check's warnings for a rule just saved: a metric the lake has no type for is saved,
 * and the user hears that its functions weren't checked against it. The save already succeeded, so
 * a check that can't answer (busy, say) leaves the warnings out rather than failing the command.
 */
async function saveWarnings(client: RuleClient, pipeline: MetricsPipeline, rule: RuleJson): Promise<SchemaAnomalyRuleProblem[]> {
  try {
    return (await client.checkAnomalyRule(checkRequest(pipeline, rule))).warnings ?? [];
  } catch {
    return [];
  }
}

export async function deleteRule(client: RuleClient, jobId: string, name: string): Promise<RuleSaved> {
  const pipeline = await loadMetricsPipeline(client, jobId);
  const saved = await saveRules(client, pipeline, removeRule(rulesOf(pipeline.input), name));
  return { jobId, version: saved?.version, ruleName: name, result: 'removed' };
}

export interface RuleTestOptions {
  ruleName: string;
  draft?: RuleJson;
  durationSeconds?: number;
  start?: string;
  end?: string;
  wait: boolean;
  sleep?: (ms: number) => Promise<void>;
}

/** Starts a test of a saved rule or a draft, and with `wait`, polls it until it has finished. */
export async function runRuleTest(client: RuleClient, jobId: string, options: RuleTestOptions): Promise<SchemaRuleTestRun> {
  const pipeline = await loadMetricsPipeline(client, jobId);
  const limits = await client.getRuleTestLimits();
  const range: SchemaRuleTestRangeRequest = options.start !== undefined
    ? { start: options.start, ...(options.end !== undefined && { end: options.end }) }
    : { durationSeconds: options.durationSeconds ?? limits.defaultRangeSeconds };
  const run = await client.startRuleTest({
    // The pipeline's own input, as the server stored it, with the draft in place.
    input: testInput(pipeline, options.ruleName, options.draft) as SchemaMetricsReducerTemplateInput,
    ruleName: options.ruleName,
    range,
  });
  if (!options.wait) return run;
  const sleep = options.sleep ?? ((ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms)));
  let current = run;
  // A run has ended when finishedAt is set, whatever its status word.
  while (current.finishedAt === undefined) {
    await sleep(limits.pollIntervalMillis);
    current = await client.getRuleTest(run.id);
  }
  return current;
}

/**
 * Whether a rule test ended without a result: it failed (its error says why, such as
 * ENGINE_TIMEOUT) or was cancelled. A run still going, as --no-wait returns it, hasn't failed.
 */
export function ruleTestFailed(run: SchemaRuleTestRun): boolean {
  return run.finishedAt !== undefined && run.status !== 'SUCCEEDED';
}

/** A rule file's text; `-` reads it from stdin. */
export async function ruleText(path: string, readStdin = defaultApiCommandIo.readStdin): Promise<string> {
  return path === '-' ? readStdin() : readFile(path, 'utf8');
}

async function ruleFromFile(path: string): Promise<RuleJson> {
  return parseRule(await ruleText(path));
}

/** rule:list's table rows. */
export function ruleRows(rules: StoredRule[]): Record<string, unknown>[] {
  return rules.map(rule => ({ name: ruleName(rule), condition: rule['condition'], anomalyDuration: rule['anomalyDuration'],
    actions: Array.isArray(rule['actions']) ? rule['actions'].length : 0 }));
}

function ruleName(rule: StoredRule): string {
  const name = rule['name'];
  return typeof name === 'string' && name.trim() !== '' ? name : UNNAMED_RULE;
}

/** A past range such as 30m, 6h or 2d, in seconds. */
export function rangeOption(value: string): number {
  const match = /^(\d+)(m|h|d)$/.exec(value);
  const seconds = match ? Number(match[1]) * (match[2] === 'm' ? 60 : match[2] === 'h' ? 3600 : 86_400) : NaN;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new InvalidArgumentError('Expected a range such as 30m, 6h or 2d');
  }
  return seconds;
}

function instantOption(value: string): string {
  if (Number.isNaN(Date.parse(value))) throw new InvalidArgumentError('Expected an ISO time such as 2026-12-01T00:00:00Z');
  return new Date(value).toISOString();
}

export class MetricsRuleCommand implements ICommand {
  addToProgram(program: Command, merge: MergeConfiguration): void {
    const list = readCommand(program, 'rule:list <job-id>',
      "List a metrics pipeline's anomaly rules and their actions", 'table');
    readAction(list, merge, async global => {
      const options = { ...global, ...list.opts<ReadOutputOptions>() };
      const pipeline = await loadMetricsPipeline(createApiClient(options), list.args[0] ?? '');
      const rules = rulesOf(pipeline.input);
      await writeReadOutput(
        { jobId: pipeline.job.id, version: pipeline.job.version, rules },
        options,
        ruleRows(rules));
    });

    const get = readCommand(program, 'rule:get <job-id> <rule-name>', 'Get one anomaly rule as JSON, ready to edit and pass to rule:set');
    readAction(get, merge, async global => {
      const options = { ...global, ...get.opts<ReadOutputOptions>() };
      const pipeline = await loadMetricsPipeline(createApiClient(options), get.args[0] ?? '');
      const name = get.args[1] ?? '';
      const rule = rulesOf(pipeline.input).find(candidate => candidate['name'] === name);
      if (rule === undefined) throw new Error(`The pipeline has no rule named ${name}; grepr rule:list lists them.`);
      await writeReadOutput(rule, options);
    });

    const check = readCommand(program, 'rule:check <job-id> <rule-file>',
      "Check a rule (a JSON file, or - for stdin) as the pipeline's save would, without saving it; lists every problem");
    readAction(check, merge, async global => {
      const options = { ...global, ...check.opts<ReadOutputOptions>() };
      const client = createApiClient(options);
      const pipeline = await loadMetricsPipeline(client, check.args[0] ?? '');
      const rule = await ruleFromFile(check.args[1] ?? '');
      await writeReadOutput(await client.checkAnomalyRule(checkRequest(pipeline, rule)), options);
    });

    const set = readCommand(program, 'rule:set <job-id> <rule-file>',
      'Add a rule (a JSON file, or - for stdin), or replace the rule with its name, and save the pipeline');
    readAction(set, merge, async global => {
      const options = { ...global, ...set.opts<ReadOutputOptions>() };
      const rule = await ruleFromFile(set.args[1] ?? '');
      await writeReadOutput(await setRule(createApiClient(options), set.args[0] ?? '', rule), options);
    });

    const remove = readCommand(program, 'rule:delete <job-id> <rule-name>', 'Remove a rule by name and save the pipeline');
    readAction(remove, merge, async global => {
      const options = { ...global, ...remove.opts<ReadOutputOptions>() };
      await writeReadOutput(await deleteRule(createApiClient(options), remove.args[0] ?? '', remove.args[1] ?? ''), options);
    });

    const test = readCommand(program, 'rule:test <job-id> [rule-name]',
      'Test a saved rule, or a draft from --file, on the metrics history: when it would have fired. Nothing is sent')
      .option('--file <rule-file>', 'A draft rule (JSON) to test in place of the saved rule with its name, or as a new one')
      .option('--last <range>', 'Test the past range, such as 30m, 6h or 2d (default: the server default)', rangeOption)
      .option('--start <time>', 'Test from this ISO time', instantOption)
      .option('--end <time>', 'Test until this ISO time (default: now)', instantOption)
      .option('--no-wait', 'Return the started run instead of waiting for its result');
    readAction(test, merge, async global => {
      const flags = test.opts<ReadOutputOptions & { file?: string; last?: number; start?: string; end?: string; wait: boolean }>();
      const options = { ...global, ...flags };
      if (flags.last !== undefined && flags.start !== undefined) throw new Error('Pass --last or --start, not both');
      if (flags.end !== undefined && flags.start === undefined) throw new Error('--end needs --start');
      const draft = flags.file === undefined ? undefined : await ruleFromFile(flags.file);
      const ruleName = draft?.name ?? test.args[1];
      if (ruleName === undefined) throw new Error('Name a saved rule, or pass a draft with --file');
      const run = await runRuleTest(createApiClient(options), test.args[0] ?? '', {
        ruleName, draft, durationSeconds: flags.last, start: flags.start, end: flags.end, wait: flags.wait,
      });
      await writeReadOutput(run, options);
      // As job:draft does for a failed run: the run is shown, and a script reads the failure
      // from the exit status.
      if (ruleTestFailed(run)) process.exitCode = 1;
    });

    const summary = readCommand(program, 'anomaly:summary <job-id>',
      "Summarize a metrics pipeline's rules: keys anomalous now and episodes started, per rule (default: past day)")
      .option('--from <time>', 'Range start (ISO time)', instantOption)
      .option('--to <time>', 'Range end (ISO time)', instantOption);
    readAction(summary, merge, async global => {
      const options = { ...global, ...summary.opts<ReadOutputOptions & { from?: string; to?: string }>() };
      await writeReadOutput(await createApiClient(options).getAnomalySummary(summary.args[0] ?? '',
        { from: options.from, to: options.to }), options);
    });

    const history = readCommand(program, 'anomaly:history <job-id>',
      "Page a metrics pipeline's anomaly episodes, newest first", 'table')
      .option('--state <state>', "'open' for the episodes open now, or 'all' (default) for those started in the range")
      .option('--rule <name...>', 'Keep only these rules')
      .option('--key <text>', 'Keep only episodes whose key contains this text, such as host:web-1')
      .option('--from <time>', 'Range start (ISO time; default: 30 days before --to)', instantOption)
      .option('--to <time>', 'Range end (ISO time; default: now)', instantOption)
      .option('--cursor <cursor>', "The previous page's nextCursor")
      .option('--limit <n>', 'Episodes per page, 1 to 200 (default 50)', integerOption(1, 200));
    readAction(history, merge, async global => {
      const options = { ...global, ...history.opts<ReadOutputOptions & {
        state?: string; rule?: string[]; key?: string; from?: string; to?: string; cursor?: string; limit?: number;
      }>() };
      const page = await createApiClient(options).getAnomalyHistory(history.args[0] ?? '', {
        state: options.state, rule: options.rule, key: options.key, from: options.from, to: options.to,
        cursor: options.cursor, limit: options.limit,
      });
      await writeReadOutput(page, options,
        page.episodes.map(episode => ({ rule: episode.rule, key: episode.key, start: episode.start, end: episode.end })),
        page.nextCursor === undefined ? undefined : `More episodes: --cursor ${page.nextCursor}`);
    });

    const targets = readCommand(program, 'notification-target:list',
      "List the organization's notification targets: the ids a rule's notify action names", 'table');
    readAction(targets, merge, async global => {
      const options = { ...global, ...targets.opts<ReadOutputOptions>() };
      const list = await createApiClient(options).listNotificationTargets();
      await writeReadOutput(list, options, list.map(target => ({ id: target.id, name: target.name, type: target.type })));
    });
  }
}
