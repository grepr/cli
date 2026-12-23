import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { Command, CommanderError } from 'commander';
import { TemporaryExceptionCommand } from '../../../main/typescript/commands/temporary-exception-command.js';

const JOB_ID = 'job-1';
const EXCEPTION_ID = 'tex-1';
const QUERY = 'service:checkout status:error';
const TRIGGER_QUERY = 'service:billing status:critical';
const REASON = 'checkout incident';
const OPERATION = 'log_reducer';
const ONE_HOUR = 'PT1H';
const TWO_HOURS = 'PT2H';
const FIFTEEN_MINUTES = 'PT15M';
const STARTS_AT = '2026-12-20T10:00:00Z';
const ENDS_AT = '2026-12-20T11:00:00Z';
const ENDED_AT = '2026-12-20T10:05:00Z';
const SECOND_OPERATION = 'log_reducer_audit';
const MAX_DURATION = 'PT24H';
const NEXT_CURSOR = 'cursor-2';
const COLLECTION_PATH = `/api/v1/jobs/${JOB_ID}/temporary-exceptions`;
const EXTEND_PATH = `${COLLECTION_PATH}/${EXCEPTION_ID}/extend`;
const END_PATH = `${COLLECTION_PATH}/${EXCEPTION_ID}/end`;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_CONFLICT = 409;

const EXCEPTION = {
  id: EXCEPTION_ID,
  jobId: JOB_ID,
  status: 'ACTIVE',
  source: 'USER',
  operation: OPERATION,
  query: { type: 'datadog-query', query: QUERY },
  startsAt: STARTS_AT,
  endsAt: ENDS_AT,
  createdBy: 'Ada'
};
const TRIGGER_EXCEPTION = {
  id: EXCEPTION_ID,
  jobId: JOB_ID,
  status: 'ACTIVE',
  source: 'TRIGGER',
  operation: OPERATION,
  ruleQuery: { type: 'datadog-query', query: TRIGGER_QUERY },
  startsAt: STARTS_AT,
  endsAt: ENDS_AT,
  createdBy: 'pipeline'
};
const ENDED_EXCEPTION = { ...EXCEPTION, status: 'ENDED', endReason: 'ENDED', endedAt: ENDED_AT, endedBy: 'Ada' };
const POLICY = { maxActiveExceptions: 10, maxDuration: MAX_DURATION, maxBackfillLookback: ONE_HOUR };
const LIST = {
  exceptions: [EXCEPTION],
  operations: [OPERATION],
  policy: POLICY
};
const CONFLICT = { code: HTTP_CONFLICT, message: 'Too many active exceptions', activeExceptions: 10, maxActiveExceptions: 10 };

const config = { orgName: 'acme', apiBaseUrl: 'https://example.test/api', authBaseUrl: 'https://auth.test',
  clientId: 'test', authMethod: 'none' as const, authCache: false, browser: false };
let output: string[];
let errors: string[];
let requests: Request[];
let fixture: object;
let status: number;

function program(): Command {
  const cli = new Command().exitOverride().configureOutput({ writeErr: text => { errors.push(text); } });
  cli.option('-o, --output <file>').option('--debug').option('-q, --quiet');
  new TemporaryExceptionCommand().addToProgram(cli, async opts => ({ ...config, ...opts }));
  return cli;
}

beforeEach(() => {
  output = []; errors = []; requests = []; fixture = {}; status = HTTP_OK;
  vi.spyOn(console, 'log').mockImplementation(text => { output.push(String(text)); });
  vi.spyOn(console, 'error').mockImplementation(text => { errors.push(String(text)); });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    requests.push(new Request(input));
    return new Response(JSON.stringify(fixture), { status, headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0; });

const run = (...args: string[]) => program().parseAsync(args, { from: 'user' });
const urlOf = (request: Request | undefined) => new URL(request?.url ?? 'https://missing.test');
const printed = () => output.join('\n');
const diagnostics = () => errors.join('\n');

describe('temporary-exception:list', () => {
  it('test_list_defaults_asksForNoFilterAndKeepsTheWholeAnswer', async () => {
    fixture = LIST;
    await run('temporary-exception:list', '--job-id', JOB_ID, '--format', 'raw');
    expect(JSON.parse(output[0] ?? '')).toEqual(LIST);
    expect(requests[0]?.method).toBe('GET');
    expect(urlOf(requests[0]).pathname).toBe(COLLECTION_PATH);
    expect(urlOf(requests[0]).search).toBe('');
  });

  it('test_list_endedFilters_sendsEachOnceAndRepeatsTheSource', async () => {
    fixture = LIST;
    await run('temporary-exception:list', '--job-id', JOB_ID, '--state', 'ended', '--source', 'USER', '--source', 'API',
      '--rule-engine-name', 'step', '--trigger-id', 'trigger-1', '--limit', '20', '--cursor', NEXT_CURSOR, '--format', 'raw');
    const params = urlOf(requests[0]).searchParams;
    expect([params.get('state'), params.getAll('source'), params.get('ruleEngineName'), params.get('triggerId'),
      params.get('limit'), params.get('cursor')])
      .toEqual(['ended', ['USER', 'API'], 'step', 'trigger-1', '20', NEXT_CURSOR]);
  });

  it('test_list_stateInUpperCase_isReadAsTheApiValue', async () => {
    fixture = LIST;
    await run('temporary-exception:list', '--job-id', JOB_ID, '--state', 'ENDED', '--format', 'raw');
    expect(urlOf(requests[0]).searchParams.get('state')).toBe('ended');
  });

  it('test_list_endedTableWithMorePages_showsRowsWhenEachEndedAndHowToGetTheNextPage', async () => {
    fixture = { ...LIST, exceptions: [ENDED_EXCEPTION], nextCursor: NEXT_CURSOR };
    await run('temporary-exception:list', '--job-id', JOB_ID, '--state', 'ended', '--format', 'table');
    expect(printed()).toContain(EXCEPTION_ID);
    expect(printed()).toContain(QUERY);
    expect(printed()).toContain(ENDED_AT);
    expect(printed()).toContain(ENDS_AT);
    expect(printed()).toContain(`--cursor ${NEXT_CURSOR}`);
  });

  it('test_list_endedCsv_hasAnEndedAtColumnWithWhenTheExceptionEnded', async () => {
    fixture = { ...LIST, exceptions: [ENDED_EXCEPTION] };
    await run('temporary-exception:list', '--job-id', JOB_ID, '--state', 'ended', '--format', 'csv');
    const [header = '', row = ''] = printed().split('\n');
    expect(header.split(',')).toContain('endedAt');
    expect(row).toContain(ENDED_AT);
  });

  it('test_list_emptyTable_stillNamesTheReducersAndTheLimitsAndLabelsTheActiveMaximum', async () => {
    fixture = { exceptions: [], operations: [OPERATION, SECOND_OPERATION], policy: POLICY };
    await run('temporary-exception:list', '--job-id', JOB_ID, '--format', 'table');
    expect(printed()).toContain('No results.');
    expect(printed()).toContain(`${OPERATION}, ${SECOND_OPERATION}`);
    expect(printed()).toContain(`at most ${MAX_DURATION}`);
    expect(printed()).toContain(`at most ${ONE_HOUR}`);
    expect(printed()).toContain('At most 10 started by people or the API can be active');
  });

  it('test_list_triggerException_showsTheQueryOfTheRuleThatFired', async () => {
    fixture = { ...LIST, exceptions: [TRIGGER_EXCEPTION] };
    await run('temporary-exception:list', '--job-id', JOB_ID, '--format', 'table');
    expect(printed()).toContain(TRIGGER_QUERY);
    expect(printed()).toContain('TRIGGER');
  });

  it('test_list_pipelineWithoutAReducerThatTakesExceptions_saysSo', async () => {
    fixture = { exceptions: [], operations: [], policy: POLICY };
    await run('temporary-exception:list', '--job-id', JOB_ID, '--format', 'table');
    expect(printed()).toContain('No reducer in this pipeline takes temporary exceptions.');
  });
});

describe('temporary-exception:create', () => {
  it('test_create_newException_sendsTheRequestAndReportsCreated', async () => {
    fixture = EXCEPTION;
    status = HTTP_CREATED;
    await run('temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--duration', ONE_HOUR,
      '--reason', REASON, '--format', 'raw');
    expect(requests[0]?.method).toBe('POST');
    expect(urlOf(requests[0]).pathname).toBe(COLLECTION_PATH);
    expect(await requests[0]?.json()).toEqual({ query: QUERY, passthrough: { duration: ONE_HOUR }, reason: REASON });
    expect(JSON.parse(output[0] ?? '')).toEqual({ created: true, backfillStarted: false, exception: EXCEPTION });
    expect(diagnostics()).toContain('Created temporary exception');
  });

  it('test_create_newExceptionWithBackfill_reportsTheBackfillStarted', async () => {
    fixture = EXCEPTION;
    status = HTTP_CREATED;
    await run('temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--duration', ONE_HOUR,
      '--backfill-lookback', FIFTEEN_MINUTES, '--format', 'raw');
    expect(JSON.parse(output[0] ?? '')).toEqual({ created: true, backfillStarted: true, exception: EXCEPTION });
    expect(diagnostics()).not.toContain('No backfill ran');
  });

  it('test_create_activeExceptionWithTheSameQuery_reportsExtended', async () => {
    fixture = EXCEPTION;
    status = HTTP_OK;
    await run('temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--duration', ONE_HOUR, '--format', 'raw');
    expect(JSON.parse(output[0] ?? '')).toEqual({ created: false, backfillStarted: false, exception: EXCEPTION });
    expect(diagnostics()).toContain('Extended temporary exception');
    expect(diagnostics()).not.toContain('No backfill ran');
  });

  it('test_create_extensionWithARequestedBackfill_saysTheBackfillDidNotRun', async () => {
    fixture = EXCEPTION;
    status = HTTP_OK;
    await run('temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--duration', ONE_HOUR,
      '--backfill-lookback', FIFTEEN_MINUTES, '--format', 'raw');
    expect(JSON.parse(output[0] ?? '')).toEqual({ created: false, backfillStarted: false, exception: EXCEPTION });
    expect(diagnostics()).toContain('Extended temporary exception');
    expect(diagnostics()).toContain('No backfill ran: an extension never backfills.');
  });

  it('test_create_queryType_sendsATypedQuery', async () => {
    fixture = EXCEPTION;
    status = HTTP_CREATED;
    await run('temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--query-type', 'newrelic-query',
      '--duration', ONE_HOUR, '--operation', OPERATION, '--format', 'raw');
    expect(await requests[0]?.json()).toEqual({
      query: { type: 'newrelic-query', query: QUERY }, passthrough: { duration: ONE_HOUR }, operation: OPERATION
    });
  });

  it('test_create_backfillOnly_sendsNoPassthrough', async () => {
    fixture = { ...EXCEPTION, status: 'ENDED' };
    status = HTTP_CREATED;
    await run('temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--backfill-lookback', FIFTEEN_MINUTES,
      '--backfill-limit', '1000', '--format', 'raw');
    expect(await requests[0]?.json()).toEqual({ query: QUERY, backfill: { lookback: FIFTEEN_MINUTES, limit: 1000 } });
    expect(JSON.parse(output[0] ?? '').backfillStarted).toBe(true);
    expect(diagnostics()).toContain('only the backfill runs');
  });

  it('test_create_pipelineAtItsMaximum_failsWithTheConflictCounts', async () => {
    fixture = CONFLICT;
    status = HTTP_CONFLICT;
    await run('temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--duration', ONE_HOUR, '--format', 'raw');
    expect(process.exitCode).toBe(1);
    expect(output).toHaveLength(0);
    expect(diagnostics()).toContain(`HTTP ${HTTP_CONFLICT}`);
    expect(diagnostics()).toContain('"activeExceptions":10');
    expect(diagnostics()).toContain('"maxActiveExceptions":10');
  });

  it('test_create_withoutDurationOrBackfill_failsBeforeAnyRequest', async () => {
    await run('temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY);
    expect(process.exitCode).toBe(1);
    expect(diagnostics()).toContain('Give --duration, --backfill-lookback, or both');
    expect(requests).toHaveLength(0);
  });
});

describe('temporary-exception:extend and temporary-exception:end', () => {
  it('test_extend_duration_postsItForTheExceptionAndSaysWhenItEnds', async () => {
    fixture = EXCEPTION;
    await run('temporary-exception:extend', EXCEPTION_ID, '--job-id', JOB_ID, '--duration', TWO_HOURS, '--format', 'raw');
    expect(requests[0]?.method).toBe('POST');
    expect(urlOf(requests[0]).pathname).toBe(EXTEND_PATH);
    expect(await requests[0]?.json()).toEqual({ duration: TWO_HOURS });
    expect(JSON.parse(output[0] ?? '')).toEqual(EXCEPTION);
    expect(diagnostics()).toContain(`now ends at ${ENDS_AT}`);
  });

  it('test_end_exception_postsWithoutABodyAndSaysItsState', async () => {
    fixture = { ...EXCEPTION, status: 'ENDED' };
    await run('temporary-exception:end', EXCEPTION_ID, '--job-id', JOB_ID, '--format', 'raw');
    expect(requests[0]?.method).toBe('POST');
    expect(urlOf(requests[0]).pathname).toBe(END_PATH);
    expect(await requests[0]?.text()).toBe('');
    expect(diagnostics()).toContain(`${EXCEPTION_ID} is ENDED`);
  });

  it('test_end_unknownException_failsWithTheStatus', async () => {
    fixture = { code: 404, message: 'Not Found' };
    status = 404;
    await run('temporary-exception:end', EXCEPTION_ID, '--job-id', JOB_ID, '--format', 'raw');
    expect(process.exitCode).toBe(1);
    expect(output).toHaveLength(0);
    expect(diagnostics()).toContain('HTTP 404');
  });
});

describe('temporary-exception option validation', () => {
  const invalidArguments: [string[], string][] = [
    [['temporary-exception:list', '--job-id', JOB_ID, '--limit', '101'], 'integer between 1 and 100'],
    [['temporary-exception:list', '--job-id', JOB_ID, '--state', 'open'], 'Expected one of active, ended'],
    [['temporary-exception:list', '--job-id', JOB_ID, '--source', 'ROBOT'], 'Expected one of USER, API, TRIGGER'],
    [['temporary-exception:list'], '--job-id'],
    [['temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--duration', 'soon'], 'Invalid duration format'],
    [['temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--duration', ONE_HOUR, '--query-type', 'sql'],
      'Expected one of datadog-query, newrelic-query'],
    [['temporary-exception:create', '--job-id', JOB_ID, '--query', QUERY, '--duration', ONE_HOUR, '--backfill-limit', '5'],
      '--backfill-limit needs --backfill-lookback'],
    [['temporary-exception:create', '--job-id', JOB_ID, '--query', ' ', '--duration', ONE_HOUR], '--query must not be blank'],
    [['temporary-exception:extend', EXCEPTION_ID, '--job-id', JOB_ID], '--duration']
  ];

  for (const [args, expected] of invalidArguments) {
    it(`test_options_invalidArguments_failWithTheDiagnostic: ${args.slice(0, 1).join(' ')} -> ${expected}`, async () => {
      try { await run(...args); expect(process.exitCode).toBe(1); }
      catch (error) { expect(error).toBeInstanceOf(CommanderError); expect(String(error)).toContain(expected); }
      expect(diagnostics()).toContain(expected);
      expect(requests).toHaveLength(0);
      expect(output).toHaveLength(0);
    });
  }
});
