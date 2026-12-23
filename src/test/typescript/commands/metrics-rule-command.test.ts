import { afterEach, beforeEach, describe, it, expect, vi } from 'bun:test';
import { Command } from 'commander';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  MetricsRuleCommand, deleteRule, rangeOption, ruleRows, ruleText, runRuleTest, setRule, type RuleClient,
} from '@/commands/metrics-rule-command.js';
import { ApiError } from '@/lib/grepr-api-client.js';
import { CONCURRENT_EDIT, METRICS_TEMPLATE_NAME, checkRequest, loadMetricsPipeline, parseRule, type RuleJson } from '@/lib/metrics-rules.js';
import type {
  SchemaAnomalyRuleCheckRequest, SchemaAnomalyRuleCheckResponse, SchemaReadJob, SchemaRuleTestLimits, SchemaRuleTestRun, SchemaRuleTestRunRequest, SchemaTemplate, SchemaUpdateJob,
} from '@/openapi/openApiTypes.js';

const JOB_ID = '0metricsjob01';

const rule = (name: string, condition: string): RuleJson => ({
  name,
  from: { cpu: { source: 'system.cpu.user', aggregations: [{ fn: 'AVG', as: 'mean' }] } },
  per: { tags: ['host'] },
  condition,
  anomalyDuration: 'PT5M',
});

const metricsJob = (rules: Record<string, unknown>[], templateId = 'tmpl-metrics', datasetId?: string): SchemaReadJob => ({
  id: JOB_ID,
  name: 'hosts',
  organizationId: 'org1',
  version: 7,
  desiredState: 'RUNNING',
  teamIds: ['team-a'],
  jobGraph: {
    vertices: [{
      type: 'template-operation',
      name: 'template_operation',
      templateId,
      templateInputs: {
        input: { granularity: 'PT1M', ...(datasetId !== undefined && { datasetId }), ...(rules.length > 0 && { anomalies: rules }) },
      },
    }],
    edges: [],
  },
} as unknown as SchemaReadJob);

class FakeClient implements RuleClient {
  updates: SchemaUpdateJob[] = [];
  started: SchemaRuleTestRunRequest[] = [];
  polls = 0;
  conflict = false;
  refusal?: ApiError;
  checks: SchemaAnomalyRuleCheckRequest[] = [];
  checkAnswer: SchemaAnomalyRuleCheckResponse | ApiError = { problems: [] };

  constructor(private readonly job: SchemaReadJob, private readonly templateName = METRICS_TEMPLATE_NAME) {}

  async getJob(): Promise<SchemaReadJob | undefined> {
    return this.job;
  }

  async getTemplate(id: string): Promise<SchemaTemplate> {
    return { id, name: this.templateName } as unknown as SchemaTemplate;
  }

  async updateJob(_id: string, job: SchemaUpdateJob): Promise<SchemaReadJob | undefined> {
    if (this.conflict) throw new ApiError('HTTP 409: version mismatch', 409);
    if (this.refusal !== undefined) throw this.refusal;
    this.updates.push(job);
    return { ...this.job, version: job.fromVersion + 1 };
  }

  async checkAnomalyRule(request: SchemaAnomalyRuleCheckRequest): Promise<SchemaAnomalyRuleCheckResponse> {
    this.checks.push(request);
    if (this.checkAnswer instanceof ApiError) throw this.checkAnswer;
    return this.checkAnswer;
  }

  async getRuleTestLimits(): Promise<SchemaRuleTestLimits> {
    return { defaultRangeSeconds: 21_600, pollIntervalMillis: 5 } as unknown as SchemaRuleTestLimits;
  }

  async startRuleTest(request: SchemaRuleTestRunRequest): Promise<SchemaRuleTestRun> {
    this.started.push(request);
    return { id: 'run1', status: 'RUNNING' } as unknown as SchemaRuleTestRun;
  }

  async getRuleTest(id: string): Promise<SchemaRuleTestRun> {
    this.polls += 1;
    return (this.polls < 2 ? { id, status: 'RUNNING' } : { id, status: 'SUCCEEDED', finishedAt: '2026-12-20T00:00:00Z' }) as unknown as SchemaRuleTestRun;
  }
}

function savedInput(update: SchemaUpdateJob | undefined): Record<string, unknown> {
  const vertex = update?.jobGraph.vertices[0] as unknown as { templateInputs: { input: Record<string, unknown> } };
  return vertex.templateInputs.input;
}

describe('metrics rule commands', () => {
  it('test_setRule_newRule_addsItAfterTheOthersFromTheVersionRead', async () => {
    const client = new FakeClient(metricsJob([rule('disk-full', 'disk.max > 95')]));

    const saved = await setRule(client, JOB_ID, rule('cpu-hot', 'cpu.mean > 90'));

    expect(saved).toEqual({ jobId: JOB_ID, version: 8, ruleName: 'cpu-hot', result: 'added' });
    expect(client.updates[0]?.fromVersion).toBe(7);
    expect(client.updates[0]?.teamIds).toEqual(['team-a']);
    const input = savedInput(client.updates[0]);
    expect((input['anomalies'] as RuleJson[]).map(r => r.name)).toEqual(['disk-full', 'cpu-hot']);
    expect(input['granularity']).toBe('PT1M');
  });

  it('test_setRule_aMetricTheLakeHasNoTypeFor_savesAndSaysTheChecksWarning', async () => {
    const client = new FakeClient(metricsJob([], 'tmpl-metrics', 'lake-1'));
    const warning = {
      path: 'from[cpu].source',
      message: "The pipeline's lake has no type for system.cpu.user yet, so the rule's functions aren't checked against it.",
    };
    client.checkAnswer = { problems: [], warnings: [warning] };

    const saved = await setRule(client, JOB_ID, rule('cpu-hot', 'cpu.mean > 90'));

    expect(saved).toEqual({ jobId: JOB_ID, version: 8, ruleName: 'cpu-hot', result: 'added', warnings: [warning] });
    expect(client.checks.map(check => check.datasetId)).toEqual(['lake-1']);
  });

  it('test_setRule_aCheckThatCantAnswerAfterTheSave_stillReportsTheSave', async () => {
    const client = new FakeClient(metricsJob([]));
    client.checkAnswer = new ApiError('HTTP 503: busy', 503);

    const saved = await setRule(client, JOB_ID, rule('cpu-hot', 'cpu.mean > 90'));

    expect(saved).toEqual({ jobId: JOB_ID, version: 8, ruleName: 'cpu-hot', result: 'added' });
  });

  it('test_setRule_theSaveRefusesAFunctionForItsMetricsType_saysTheRefusalUnchanged', async () => {
    const client = new FakeClient(metricsJob([], 'tmpl-metrics', 'lake-1'));
    const refusal = "HTTP 400: The rule 'cpu-hot': system.cpu.user is a gauge, and Count is the number of a"
      + " distribution's observations: use another function, such as Average, Max or Latest.";
    client.refusal = new ApiError(refusal, 400);

    await expect(setRule(client, JOB_ID, rule('cpu-hot', 'cpu.mean > 90'))).rejects.toThrow(refusal);
    expect(client.checks).toEqual([]);
  });

  it('test_checkRequest_carriesThePipelinesLake', async () => {
    const pipeline = await loadMetricsPipeline(new FakeClient(metricsJob([], 'tmpl-metrics', 'lake-1')), JOB_ID);

    expect(checkRequest(pipeline, rule('cpu-hot', 'cpu.mean > 90')).datasetId).toBe('lake-1');
  });

  it('test_checkRequest_aBlankLake_isNoLake', async () => {
    const pipeline = await loadMetricsPipeline(new FakeClient(metricsJob([], 'tmpl-metrics', ' ')), JOB_ID);

    expect(checkRequest(pipeline, rule('cpu-hot', 'cpu.mean > 90')).datasetId).toBeUndefined();
  });

  it('test_setRule_existingRule_replacesItInPlace', async () => {
    const client = new FakeClient(metricsJob([rule('cpu-hot', 'cpu.mean > 80'), rule('disk-full', 'disk.max > 95')]));

    const saved = await setRule(client, JOB_ID, rule('cpu-hot', 'cpu.mean > 90'));

    expect(saved.result).toBe('replaced');
    const rules = savedInput(client.updates[0])['anomalies'] as RuleJson[];
    expect(rules.map(r => [r.name, r['condition']])).toEqual([['cpu-hot', 'cpu.mean > 90'], ['disk-full', 'disk.max > 95']]);
  });

  it('test_setRule_pipelineChanged_saysToReadItAgain', async () => {
    const client = new FakeClient(metricsJob([]));
    client.conflict = true;

    await expect(setRule(client, JOB_ID, rule('cpu-hot', 'cpu.mean > 90'))).rejects.toThrow(CONCURRENT_EDIT);
  });

  it('test_deleteRule_lastRule_savesNoRules', async () => {
    const client = new FakeClient(metricsJob([rule('cpu-hot', 'cpu.mean > 90')]));

    const saved = await deleteRule(client, JOB_ID, 'cpu-hot');

    expect(saved.result).toBe('removed');
    expect(savedInput(client.updates[0])).toEqual({ granularity: 'PT1M' });
  });

  it('test_deleteRule_missingRule_isRefusedAndNothingIsSaved', async () => {
    const client = new FakeClient(metricsJob([rule('disk-full', 'disk.max > 95')]));

    await expect(deleteRule(client, JOB_ID, 'cpu-hot')).rejects.toThrow('no rule named cpu-hot');
    expect(client.updates).toEqual([]);
  });

  it('test_loadMetricsPipeline_logPipeline_isRefused', async () => {
    const client = new FakeClient(metricsJob([], 'tmpl-logs'), 'log-reducer-job-graph-template');

    await expect(loadMetricsPipeline(client, JOB_ID)).rejects.toThrow("isn't a metrics pipeline");
  });

  it('test_runRuleTest_draftWithNoRange_testsTheDraftOverTheDefaultRangeAndWaitsForTheEnd', async () => {
    const client = new FakeClient(metricsJob([rule('cpu-hot', 'cpu.mean > 80')]));

    const run = await runRuleTest(client, JOB_ID, {
      ruleName: 'cpu-hot', draft: rule('cpu-hot', 'cpu.mean > 90'), wait: true, sleep: async () => undefined,
    });

    expect(run.finishedAt).toBe('2026-12-20T00:00:00Z');
    expect(client.polls).toBe(2);
    const sent = client.started[0];
    expect(sent?.range).toEqual({ durationSeconds: 21_600 });
    const anomalies = (sent?.input as unknown as Record<string, unknown>)['anomalies'] as RuleJson[];
    expect(anomalies.map(r => r['condition'])).toEqual(['cpu.mean > 90']);
    expect(client.updates).toEqual([]);
  });

  it('test_runRuleTest_unknownSavedRule_isRefused', async () => {
    const client = new FakeClient(metricsJob([]));

    await expect(runRuleTest(client, JOB_ID, { ruleName: 'cpu-hot', wait: false })).rejects.toThrow('no rule named cpu-hot');
  });

  it('test_checkRequest_carriesThePipelinesWindowAndTeams', async () => {
    const pipeline = await loadMetricsPipeline(new FakeClient(metricsJob([])), JOB_ID);

    expect(checkRequest(pipeline, rule('cpu-hot', 'cpu.mean > 90'))).toEqual({
      rule: rule('cpu-hot', 'cpu.mean > 90'), reducerWindow: 'PT1M', releaseFloorAtSave: false, teamIds: ['team-a'],
    });
  });

  it('test_parseRule_needsAnObjectWithAName', () => {
    expect(() => parseRule('{"condition": "x > 1"}')).toThrow('with a name');
    expect(() => parseRule('not json')).toThrow("isn't valid JSON");
  });

  it('test_ruleText_dash_readsTheRuleFromStdin', async () => {
    expect(await ruleText('-', async () => '{"name": "cpu-hot"}')).toBe('{"name": "cpu-hot"}');
  });

  it('test_ruleRows_unnamedRule_isListedAsUnnamed', () => {
    const rows = ruleRows([{ condition: 'disk.max > 95' }, rule('cpu-hot', 'cpu.mean > 90')]);

    expect(rows.map(row => row.name)).toEqual(['(unnamed)', 'cpu-hot']);
  });

  it('test_setRule_storedUnnamedRule_isKept', async () => {
    const unnamed = { condition: 'disk.max > 95', anomalyDuration: 'PT5M' };
    const client = new FakeClient(metricsJob([unnamed]));

    await setRule(client, JOB_ID, rule('cpu-hot', 'cpu.mean > 90'));

    expect(savedInput(client.updates[0])['anomalies']).toEqual([unnamed, rule('cpu-hot', 'cpu.mean > 90')]);
  });

  it('test_rangeOption_readsMinutesHoursAndDays', () => {
    expect([rangeOption('30m'), rangeOption('6h'), rangeOption('2d')]).toEqual([1800, 21_600, 172_800]);
    expect(() => rangeOption('6')).toThrow('30m, 6h or 2d');
  });
});

// grepr rule:test as the CLI runs it, against a server whose test run has already ended with `run`.
describe('rule:test exit status', () => {
  const config = { orgName: 'acme', apiBaseUrl: 'https://example.test/api', authBaseUrl: 'https://auth.test',
    clientId: 'test', authMethod: 'none' as const, authCache: false, browser: false };
  const job = metricsJob([rule('cpu-hot', 'cpu.mean > 80')]);
  const ended = { finishedAt: '2026-12-20T00:00:00Z' };
  const failed = { id: 'run1', status: 'FAILED', error: { code: 'ENGINE_TIMEOUT', message: 'The test ran out of time' }, ...ended };
  let run: Record<string, unknown>;
  let printed: string[];
  let errors: string[];
  let workDir: string;

  beforeEach(async () => {
    printed = [];
    errors = [];
    await fs.mkdir(path.resolve('build'), { recursive: true });
    workDir = await fs.mkdtemp(path.resolve('build/rule-test-exit-'));
    vi.spyOn(console, 'log').mockImplementation(text => { printed.push(String(text)); });
    vi.spyOn(console, 'error').mockImplementation(text => { errors.push(String(text)); });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(new Request(input).url).pathname;
      const body = url.endsWith('/test-limits') ? { defaultRangeSeconds: 21_600, pollIntervalMillis: 5 }
        : url.includes('/test-runs') ? run
          : url.includes('/templates/') ? { items: [{ id: 'tmpl-metrics', name: METRICS_TEMPLATE_NAME }] }
            : job;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    await fs.rm(workDir, { recursive: true });
  });

  async function ruleTest(...args: string[]): Promise<number> {
    const cli = new Command().exitOverride();
    cli.option('-o, --output <file>').option('--debug').option('-q, --quiet');
    new MetricsRuleCommand().addToProgram(cli, async opts => ({ ...config, ...opts }));
    await cli.parseAsync(['rule:test', JOB_ID, 'cpu-hot', '-f', 'raw', ...args], { from: 'user' });
    // The run came back, so the command reports no error of its own.
    expect(errors).toEqual([]);
    return Number(process.exitCode ?? 0);
  }

  it('test_ruleTest_failedRun_printsTheRunAndExits1', async () => {
    run = failed;

    expect(await ruleTest()).toBe(1);
    expect(JSON.parse(printed.join(''))).toEqual(failed);
  });

  it('test_ruleTest_failedRunWrittenToAFile_writesTheRunAndExits1', async () => {
    run = failed;
    const file = path.join(workDir, 'run.json');

    expect(await ruleTest('-o', file)).toBe(1);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(failed);
  });

  it('test_ruleTest_cancelledRun_exits1', async () => {
    run = { id: 'run1', status: 'CANCELLED', ...ended };

    expect(await ruleTest()).toBe(1);
  });

  it('test_ruleTest_succeededRun_exits0', async () => {
    run = { id: 'run1', status: 'SUCCEEDED', result: { firings: [] }, ...ended };

    expect(await ruleTest()).toBe(0);
    expect(await ruleTest('-o', path.join(workDir, 'run.json'))).toBe(0);
  });

  it('test_ruleTest_noWait_aRunStillGoing_exits0', async () => {
    run = { id: 'run1', status: 'RUNNING' };

    expect(await ruleTest('--no-wait')).toBe(0);
  });
});
