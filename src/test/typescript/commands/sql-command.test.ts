import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { Command } from 'commander';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildToolRequest, SqlCommand, validateSqlOptions } from '../../../main/typescript/commands/sql-command.js';
import { DatasetTable } from '../../../main/typescript/openapi/openApiTypes.js';

const config = { orgName: 'acme', apiBaseUrl: 'https://example.test/api', authBaseUrl: 'https://auth.test',
  clientId: 'test', authMethod: 'none' as const, authCache: false, browser: false };
let output: string[];
let errors: string[];
let requests: { path: string; body: unknown }[];
let fixture: object;
/** A literal response body, sent in place of the fixture, for digits JSON.stringify would round. */
let body: string | undefined;
let status: number;

function program(): Command {
  const cli = new Command().exitOverride().configureOutput({ writeErr: text => { errors.push(text); } });
  cli.option('-q, --quiet');
  new SqlCommand().addToProgram(cli, async opts => ({ ...config, ...opts }));
  return cli;
}

beforeEach(() => {
  output = []; errors = []; requests = []; fixture = {}; body = undefined; status = 200;
  vi.spyOn(console, 'log').mockImplementation(text => { output.push(String(text)); });
  vi.spyOn(console, 'error').mockImplementation(text => { errors.push(String(text)); });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const request = new Request(input);
    requests.push({ path: new URL(request.url).pathname, body: JSON.parse(await request.text()) });
    return new Response(body ?? JSON.stringify(fixture), { status, headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0; });
const run = (...args: string[]) => program().parseAsync(args, { from: 'user' });

const summary = {
  jobState: 'FINISHED', rowCount: 1, truncated: false, start: '2026-12-20T00:00:00Z', end: '2026-12-20T06:00:00Z',
  maxRows: 100, limitReduced: false, scanBudgetBytes: 107374182400, bytesScanned: 2048
};
const completeRun = { columns: ['service', 'n'], rows: [['api', 42]], summary };

describe('grepr sql', () => {
  it('runs SQL from the flags and prints the REST response as one JSON line', async () => {
    fixture = completeRun;
    await run('sql', 'SELECT COUNT(*) AS n FROM logs', '--dataset-id', 'ds1', '--last', '6h',
      '--max-rows', '50', '--scan-budget-bytes', '1024', '--format', 'compact');
    expect(requests).toEqual([{ path: '/api/v1/query/analytics/run', body: {
      datasetId: 'ds1', sql: 'SELECT COUNT(*) AS n FROM logs', last: '6h', maxRows: 50, scanBudgetBytes: 1024 } }]);
    expect(output).toEqual([JSON.stringify(completeRun)]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('prints a run as a table of its columns, with the summary after it', async () => {
    fixture = completeRun;
    await run('sql', 'SELECT 1', '--dataset-id', 'ds1', '--format', 'table');
    const text = output.join('\n');
    expect(text).toContain('service');
    expect(text).toContain('api');
    expect(text).toContain('42');
    expect(output.at(-1)).toBe('FINISHED: 1 row(s), scanned 2 KiB.');
  });

  it.each([
    ['a cut run', { ...summary, truncated: true, reason: 'ROW_LIMIT', message: 'More rows matched than maxRows (100).' }],
    ['a run over its scan budget', { ...summary, jobState: 'SCANNED_MAX', truncated: true, reason: 'SCANNED_MAX' }],
    ['a run that timed out', { ...summary, jobState: 'TIMED_OUT', truncated: true, reason: 'TIMED_OUT' }]
  ])('prints %s whole and exits 1', async (_name, incomplete) => {
    fixture = { ...completeRun, summary: incomplete };
    await run('sql', 'SELECT 1', '--dataset-id', 'ds1', '--format', 'compact');
    expect(output).toEqual([JSON.stringify(fixture)]);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ['table', 'a zero-row run over its scan budget', { ...summary, jobState: 'SCANNED_MAX', rowCount: 0, truncated: true,
      reason: 'SCANNED_MAX' }, [], 'SCANNED_MAX: 0 row(s), scanned 2 KiB. Incomplete (SCANNED_MAX): not the whole answer.'],
    ['csv', 'a zero-row run that timed out', { ...summary, jobState: 'TIMED_OUT', rowCount: 0, truncated: true,
      reason: 'TIMED_OUT' }, [], 'TIMED_OUT: 0 row(s), scanned 2 KiB. Incomplete (TIMED_OUT): not the whole answer.'],
    ['table', 'a run cut at its row limit with no message', { ...summary, truncated: true, reason: 'ROW_LIMIT' },
      [['api', 42]], 'FINISHED: 1 row(s), scanned 2 KiB. Incomplete (ROW_LIMIT): not the whole answer.']
  ])('still says on stderr, with --quiet -f %s, that %s is incomplete, and exits 1', async (format, _name, incomplete,
    rows, warning) => {
    fixture = { ...completeRun, rows, summary: incomplete };
    await run('-q', 'sql', 'SELECT 1', '--dataset-id', 'ds1', '--format', format);
    expect(errors).toEqual([warning]);
    expect(output.join('\n')).not.toContain('Incomplete');
    expect(process.exitCode).toBe(1);
  });

  it('names an incomplete run\'s reason in the footer when the server sent no message', async () => {
    fixture = { ...completeRun, summary: { ...summary, truncated: true, reason: 'ROW_LIMIT' } };
    await run('sql', 'SELECT 1', '--dataset-id', 'ds1', '--format', 'table');
    expect(output.at(-1)).toBe('FINISHED: 1 row(s), scanned 2 KiB. Incomplete (ROW_LIMIT): not the whole answer.');
  });

  it('keeps 64-bit numbers digit for digit in JSON and in a table', async () => {
    body = '{"columns":["orderId","n"],"rows":[[1357924680123456789,1],[1357924680123456790,2]],'
      + `"summary":${JSON.stringify({ ...summary, rowCount: 2 })}}`;
    await run('sql', 'SELECT 1', '--dataset-id', 'ds1', '--format', 'compact');
    expect(output).toEqual([body]);

    output = [];
    await run('sql', 'SELECT 1', '--dataset-id', 'ds1', '--format', 'pretty');
    expect(output.join('\n')).toContain('      1357924680123456789,');
    expect(output.join('\n')).toContain('      1357924680123456790,');

    output = [];
    await run('sql', 'SELECT 1', '--dataset-id', 'ds1', '--format', 'table');
    expect(output.join('\n')).toContain('1357924680123456789');
    expect(output.join('\n')).toContain('1357924680123456790');
  });

  const filteredCheck = { valid: true, diagnostics: [], diagnosticCount: 0, truncated: false, datasetId: 'ds1',
    start: summary.start, end: summary.end, maxRows: 100, limitReduced: false, scanBudgetBytes: 1024,
    sql: 'SELECT COUNT(*) AS n FROM logs',
    tables: [{ alias: 'logs', table: 'logs_raw', filter: { type: 'query', query: 'service:api' } }] };

  it('shows a builder\'s SQL with the tables and filter it runs over', async () => {
    fixture = filteredCheck;
    await run('sql', 'SELECT 1', '--check', '--format', 'table', '--dataset-id', 'ds1');
    expect(output.at(-1)).toBe([
      'Valid. Scan budget 1 KiB.',
      'Runs as this SQL over the tables below, each with its filter; the SQL alone applies no filter.'
        + ' --format pretty prints both as JSON, to send as sql and tables with --request.',
      'SQL: SELECT COUNT(*) AS n FROM logs',
      'Table logs: logs_raw, filter {"type":"query","query":"service:api"}'
    ].join('\n'));
  });

  it('keeps a builder\'s SQL and filter out of the stderr footer in JSON mode', async () => {
    fixture = filteredCheck;
    await run('sql', 'SELECT 1', '--check', '--format', 'compact', '--dataset-id', 'ds1');
    expect(output).toEqual([JSON.stringify(filteredCheck)]);
    expect(errors).toEqual(['Valid. Scan budget 1 KiB.']);
  });

  it('checks without running, and exits 1 for an invalid query', async () => {
    fixture = { valid: false, diagnostics: [{ path: 'sql', message: 'Unknown column x' }], diagnosticCount: 1,
      truncated: false, datasetId: 'ds1', start: summary.start, end: summary.end, maxRows: 100, limitReduced: false,
      scanBudgetBytes: 1024 };
    await run('sql', 'SELECT x FROM logs', '--dataset-id', 'ds1', '--check', '--format', 'compact');
    expect(requests.map(request => request.path)).toEqual(['/api/v1/query/analytics/check']);
    expect(output).toEqual([JSON.stringify(fixture)]);
    expect(process.exitCode).toBe(1);
  });

  it('exits 0 for a valid check', async () => {
    fixture = { valid: true, diagnostics: [], diagnosticCount: 0, truncated: false, datasetId: 'ds1',
      start: summary.start, end: summary.end, maxRows: 100, limitReduced: false, scanBudgetBytes: 1024,
      sql: 'SELECT COUNT(*) AS n FROM logs' };
    await run('sql', 'SELECT COUNT(*) AS n FROM logs', '--dataset-id', 'ds1', '--check', '--format', 'table');
    expect(output.at(-1)).toContain('Valid. Scan budget 1 KiB.\nRuns as this SQL over the tables below');
    expect(output.at(-1)).toContain('\nSQL: SELECT COUNT(*) AS n FROM logs');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('describes a table\'s fields with the paging flags, and names the next page', async () => {
    fixture = { fields: [{ name: 'message', type: 'STRING' }], rowCount: 30, truncated: true, nextOffset: 26 };
    await run('sql', '--describe', '--dataset-id', 'ds1', '--table', 'logs_raw', '--prefix', 'me',
      '--offset', '25', '--limit', '1', '--format', 'table');
    expect(requests).toEqual([{ path: '/api/v1/query/analytics/describe', body: {
      datasetId: 'ds1', table: 'logs_raw', prefix: 'me', offset: 25, limit: 1 } }]);
    expect(output.at(-1)).toBe('Entries 26-26 of 30. Next page: --offset 26');
  });

  it('prints a dataset\'s limits under its tables', async () => {
    fixture = { tables: [{ table: 'logs_raw', alias: 'logs' }], rowCount: 1, truncated: false,
      limits: { defaultLast: '1h', maxRange: '7d', defaultMaxRows: 100, maxRows: 1000,
        defaultScanBudgetBytes: 107374182400, maxScanBudgetBytes: 1099511627776 } };
    await run('sql', '--describe', '--dataset-id', 'ds1', '--format', 'table');
    expect(output.at(-1)).toBe('Entries 1-1 of 1.\nRange: last 1h by default, at most 7d. Rows: 100 by default,'
      + ' at most 1000. Scan budget: 100 GiB by default, at most 1 TiB.');
  });

  it('reports a refused request with its status and exits 1', async () => {
    status = 400;
    fixture = { code: 400, message: 'The range spans more than 7 days.' };
    await run('sql', 'SELECT 1', '--dataset-id', 'ds1', '--last', '8d');
    expect(errors.join('\n')).toContain('HTTP 400');
    expect(errors.join('\n')).toContain('The range spans more than 7 days.');
    expect(output).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });

  it('exits 130 when interrupted, and removes its SIGINT listener', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async input => {
      const request = new Request(input);
      setTimeout(() => process.emit('SIGINT'), 5);
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
      });
    });
    const listeners = process.listenerCount('SIGINT');
    await run('sql', 'SELECT 1', '--dataset-id', 'ds1', '--format', 'compact');
    expect(process.exitCode).toBe(130);
    expect(output).toHaveLength(0);
    expect(errors.join('')).toContain('Interrupted');
    expect(process.listenerCount('SIGINT')).toBe(listeners);
  }, 1000);

  it('sends a --request file, with each flag given in its place', async () => {
    await fs.mkdir(path.resolve('build'), { recursive: true });
    const dir = await fs.mkdtemp(path.resolve('build/sql-command-'));
    try {
      const file = path.join(dir, 'draft.json');
      await fs.writeFile(file, JSON.stringify({ datasetId: 'ds1', builder: { from: 'logs', select: [] }, last: '1h' }));
      fixture = completeRun;
      await run('sql', '--request', file, '--last', '6h', '--format', 'compact');
      expect(requests[0]?.body).toEqual({ datasetId: 'ds1', builder: { from: 'logs', select: [] }, last: '6h' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a --request that isn\'t one JSON object', async () => {
    await expect(buildToolRequest(undefined, { format: 'compact', request: 'x' }, async () => '[1]'))
      .rejects.toThrow('--request must hold one JSON object');
    await expect(buildToolRequest(undefined, { format: 'compact', request: 'x' }, async () => '{'))
      .rejects.toThrow('--request isn\'t JSON');
    await expect(buildToolRequest('SELECT 1', { format: 'compact' }))
      .rejects.toThrow('Give --dataset-id, or a datasetId in --request');
  });

  it.each([
    ['--describe with SQL', 'SELECT 1', { describe: true }, '--describe lists metadata and takes no query: remove the SQL'],
    ['--describe with --check', undefined, { describe: true, check: true }, 'remove --check'],
    ['--table without --describe', 'SELECT 1', { table: DatasetTable.logs_raw }, '--table only work with --describe'],
    ['a query with neither SQL nor --request', undefined, {}, 'Give a Grepr SQL query, or a request with --request']
  ] as const)('refuses %s', (_name, sql, flags, message) => {
    expect(() => validateSqlOptions(sql, { format: 'compact', ...flags })).toThrow(message);
  });
});
