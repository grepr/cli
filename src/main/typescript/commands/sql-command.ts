import { readFile } from 'node:fs/promises';
import { InvalidArgumentError, type Command } from 'commander';
import type { ICommand } from '../lib/command-registry.js';
import type { CliOptions, MergeConfiguration } from '../types.js';
import { createApiClient } from '../lib/api-client-factory.js';
import { readAction, readCommand, writeReadOutput, type ReadOutputOptions } from '../lib/investigation-output.js';
import { quoteInexactNumbers } from '../lib/json-indent.js';
import {
  AnalyticsDescribeRequestSection,
  AnalyticsRunSummaryJobState,
  DatasetTable,
  type SchemaAnalyticsCheckResponse,
  type SchemaAnalyticsDescribeRequest,
  type SchemaAnalyticsDescribeResponse,
  type SchemaAnalyticsRunResponse,
  type SchemaAnalyticsToolRequest
} from '../openapi/openApiTypes.js';

/** The exit code of a run the user interrupted: 128 + SIGINT. */
export const INTERRUPTED_EXIT_CODE = 130;

export interface SqlCommandOptions extends ReadOutputOptions {
  describe?: boolean;
  check?: boolean;
  request?: string;
  datasetId?: string;
  table?: DatasetTable;
  section?: AnalyticsDescribeRequestSection;
  prefix?: string;
  offset?: number;
  limit?: number;
  last?: string;
  start?: string;
  end?: string;
  maxRows?: number;
  scanBudgetBytes?: number;
}

/** Flags only --describe reads, and flags only a query reads: each is refused on the other. */
const DESCRIBE_FLAGS = ['table', 'section', 'prefix', 'offset', 'limit'] as const;
const QUERY_FLAGS = ['check', 'request', 'last', 'start', 'end', 'maxRows', 'scanBudgetBytes'] as const;

const FLAG_NAMES: Readonly<Record<string, string>> = {
  table: '--table', section: '--section', prefix: '--prefix', offset: '--offset', limit: '--limit',
  check: '--check', request: '--request', last: '--last', start: '--start', end: '--end',
  maxRows: '--max-rows', scanBudgetBytes: '--scan-budget-bytes'
};

function nonNegativeInteger(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InvalidArgumentError('Expected a whole number, 0 or more');
  }
  return Number(value);
}

function tableOption(value: string): DatasetTable {
  const table = Object.values(DatasetTable).find(candidate => candidate === value);
  if (table === undefined) throw new InvalidArgumentError(`Expected one of ${Object.values(DatasetTable).join(', ')}`);
  return table;
}

function sectionOption(value: string): AnalyticsDescribeRequestSection {
  const section = Object.values(AnalyticsDescribeRequestSection).find(candidate => candidate === value);
  if (section === undefined) {
    throw new InvalidArgumentError(`Expected one of ${Object.values(AnalyticsDescribeRequestSection).join(', ')}`);
  }
  return section;
}

/** Refuses flags the chosen mode doesn't read, so none is silently ignored. */
export function validateSqlOptions(sql: string | undefined, options: SqlCommandOptions): void {
  if (options.describe) {
    const misplaced = QUERY_FLAGS.filter(flag => options[flag] !== undefined).map(flag => FLAG_NAMES[flag]);
    if (sql !== undefined) misplaced.unshift('the SQL');
    if (misplaced.length > 0) {
      throw new Error(`--describe lists metadata and takes no query: remove ${misplaced.join(', ')}`);
    }
    return;
  }
  const misplaced = DESCRIBE_FLAGS.filter(flag => options[flag] !== undefined);
  if (misplaced.length > 0) {
    throw new Error(`${misplaced.map(flag => FLAG_NAMES[flag]).join(', ')} only work with --describe`);
  }
  if (sql === undefined && options.request === undefined) {
    throw new Error('Give a Grepr SQL query, or a request with --request FILE (- reads stdin)');
  }
}

async function readRequestText(path: string): Promise<string> {
  if (path !== '-') return readFile(path, 'utf8');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The request a query runs as: the --request file's, with each flag given on the command line in
 * its place, and the SQL argument as its sql.
 */
export async function buildToolRequest(sql: string | undefined, options: SqlCommandOptions,
  readText: (path: string) => Promise<string> = readRequestText): Promise<SchemaAnalyticsToolRequest> {
  let request: Partial<SchemaAnalyticsToolRequest> = {};
  if (options.request !== undefined) {
    const text = await readText(options.request);
    let parsed: Partial<SchemaAnalyticsToolRequest>;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`--request isn't JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('--request must hold one JSON object: the analytics request');
    }
    request = parsed;
  }
  const datasetId = options.datasetId ?? request.datasetId;
  if (!datasetId) throw new Error('Give --dataset-id, or a datasetId in --request');
  return {
    ...request,
    datasetId,
    ...(sql !== undefined && { sql }),
    ...(options.last !== undefined && { last: options.last }),
    ...(options.start !== undefined && { start: options.start }),
    ...(options.end !== undefined && { end: options.end }),
    ...(options.maxRows !== undefined && { maxRows: options.maxRows }),
    ...(options.scanBudgetBytes !== undefined && { scanBudgetBytes: options.scanBudgetBytes })
  };
}

export function buildDescribeRequest(options: SqlCommandOptions): SchemaAnalyticsDescribeRequest {
  return {
    ...(options.datasetId !== undefined && { datasetId: options.datasetId }),
    ...(options.table !== undefined && { table: options.table }),
    ...(options.section !== undefined && { section: options.section }),
    ...(options.prefix !== undefined && { prefix: options.prefix }),
    ...(options.offset !== undefined && { offset: options.offset }),
    ...(options.limit !== undefined && { limit: options.limit })
  };
}

/** Only a run that read to the end, or stopped at a limit with nothing withheld, is the whole answer. */
export function isCompleteRun(response: SchemaAnalyticsRunResponse): boolean {
  return response.summary.jobState === AnalyticsRunSummaryJobState.FINISHED && !response.summary.truncated;
}

function bytes(value: number): string {
  const units = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1 && size % 1024 === 0) {
    size /= 1024;
    unit++;
  }
  return `${size} ${units[unit]}`;
}

function describeRows(response: SchemaAnalyticsDescribeResponse): Record<string, unknown>[] {
  if (response.datasets) return response.datasets.map(dataset => ({ ...dataset }));
  if (response.tables) return response.tables.map(table => ({ ...table }));
  if (response.fields) return response.fields.map(field => ({ ...field }));
  if (response.functions) return response.functions.map(fn => ({ ...fn }));
  return (response.reservedWords ?? []).map(word => ({ word }));
}

function describeFooter(response: SchemaAnalyticsDescribeResponse, offset: number): string {
  const shown = describeRows(response).length;
  const lines = [`Entries ${shown === 0 ? 0 : offset + 1}-${offset + shown} of ${response.rowCount}.`
    + (response.nextOffset == null ? '' : ` Next page: --offset ${response.nextOffset}`)];
  const limits = response.limits;
  if (limits) {
    lines.push(`Range: last ${limits.defaultLast} by default, at most ${limits.maxRange}.`
      + ` Rows: ${limits.defaultMaxRows} by default, at most ${limits.maxRows}.`
      + ` Scan budget: ${bytes(limits.defaultScanBudgetBytes)} by default, at most ${bytes(limits.maxScanBudgetBytes)}.`);
  }
  return lines.join('\n');
}

/** An invalid query's problems, or a valid one's range and limits as one row. */
function checkRows(response: SchemaAnalyticsCheckResponse): Record<string, unknown>[] {
  if (!response.valid) return response.diagnostics.map(diagnostic => ({ ...diagnostic }));
  return [{
    datasetId: response.datasetId, start: response.start, end: response.end, maxRows: response.maxRows,
    scanBudgetBytes: response.scanBudgetBytes
  }];
}

const isTabular = (options: ReadOutputOptions): boolean => options.format === 'table' || options.format === 'csv';

/**
 * A table or CSV shows a builder's SQL with the tables it runs over, since the builder's filter is
 * kept in those tables and the SQL alone would read every row. JSON output carries both fields, so
 * its footer, on stderr, names neither and keeps the query's literals off that channel.
 */
function checkFooter(response: SchemaAnalyticsCheckResponse, options: ReadOutputOptions): string {
  if (!response.valid) {
    const more = response.truncated ? `, showing the first ${response.diagnostics.length}` : '';
    return `Invalid: ${response.diagnosticCount} problem(s)${more}.`;
  }
  const lines = [`Valid. Scan budget ${bytes(response.scanBudgetBytes)}.`];
  if (response.sql && isTabular(options)) {
    lines.push('Runs as this SQL over the tables below, each with its filter; the SQL alone applies no filter.'
      + ' --format pretty prints both as JSON, to send as sql and tables with --request.');
    lines.push(`SQL: ${response.sql}`);
    for (const table of response.tables ?? []) {
      lines.push(`Table ${table.alias}: ${table.table}, filter ${JSON.stringify(table.filter)}`);
    }
  } else if (!response.sql && response.sqlUnavailableReason) {
    lines.push(response.sqlUnavailableReason);
  }
  return lines.join('\n');
}

/** The rows to show in a table, read from the body as sent so that no number loses digits. */
function runRows(response: SchemaAnalyticsRunResponse, text: string): Record<string, unknown>[] {
  const rows = (JSON.parse(quoteInexactNumbers(text)) as SchemaAnalyticsRunResponse).rows;
  return rows.map(row =>
    Object.fromEntries(response.columns.map((column, index) => [column, row[index] ?? null])),
  );
}

function runFooter(response: SchemaAnalyticsRunResponse): string {
  const summary = response.summary;
  const scanned = summary.bytesScanned == null ? '' : `, scanned ${bytes(summary.bytesScanned)}`;
  const incomplete = isCompleteRun(response) ? ''
    : ` Incomplete${summary.reason ? ` (${summary.reason})` : ''}: not the whole answer.`;
  const head = `${summary.jobState}: ${summary.rowCount} row(s)${scanned}.${incomplete}`;
  return summary.message ? `${head} ${summary.message}` : head;
}

export class SqlCommand implements ICommand {
  addToProgram(program: Command, merge: MergeConfiguration): void {
    const command = readCommand(program, 'sql [sql]',
      'Describe, check or run one bounded Grepr SQL or builder query against a dataset', 'table')
      .option('--describe', 'List datasets; with --dataset-id, its tables and limits; with --table or --section, those entries. Scans no data')
      .option('--check', 'Check the query against its dataset and limits without running it. Scans no data')
      .option('--request <file>', 'The full analytics request as JSON, for builder queries and SQL joins (- reads stdin)')
      .option('--dataset-id <id>', 'Dataset to query or describe')
      .option('--table <table>', 'With --describe: list this table\'s fields', tableOption)
      .option('--section <section>', 'With --describe: list functions or reservedWords', sectionOption)
      .option('--prefix <prefix>', 'With --describe: only entries whose name starts with this, ignoring case')
      .option('--offset <number>', 'With --describe: the first entry to list', nonNegativeInteger)
      .option('--limit <number>', 'With --describe: entries per page (1-100, default 25)', nonNegativeInteger)
      .option('--last <duration>', 'Range ending now: whole minutes, hours or days such as 15m, 6h or 7d (default 1h, at most 7d)')
      .option('--start <timestamp>', 'Range start (ISO 8601); give with --end')
      .option('--end <timestamp>', 'Range end (ISO 8601); give with --start')
      .option('--max-rows <number>', 'Most rows to return (default 100, at most 1000)', nonNegativeInteger)
      .option('--scan-budget-bytes <number>', 'Most bytes the run may scan (default 100 GiB, at most 1 TiB)', nonNegativeInteger);
    command.addHelpText('after', [
      '',
      'Examples:',
      '  grepr sql --describe --dataset-id ds_example --table logs_raw',
      '  grepr sql --dataset-id ds_example --last 6h --check \'SELECT COUNT(*) AS n FROM logs\'',
      '  grepr sql --dataset-id ds_example --last 6h \'SELECT COUNT(*) AS n FROM logs\'',
      '  grepr sql --request draft.json --check',
      '',
      'Exits 0 only for a complete answer: a valid check, or a run that finished with nothing withheld.',
      'A run that stopped at a limit prints its rows and summary and exits 1. An interrupt exits 130.'
    ].join('\n'));
    readAction(command, merge, async global => {
      const options: SqlCommandOptions & CliOptions = { ...global, ...command.opts<SqlCommandOptions>() };
      await this.execute(command.args[0], options);
    });
  }

  async execute(sql: string | undefined, options: SqlCommandOptions & CliOptions): Promise<void> {
    validateSqlOptions(sql, options);
    const client = createApiClient(options);
    const controller = new AbortController();
    const interrupt = (): void => controller.abort();
    process.once('SIGINT', interrupt);
    try {
      if (options.describe) {
        const response = await client.describeAnalytics(buildDescribeRequest(options), controller.signal);
        await writeReadOutput(response, options, describeRows(response), describeFooter(response, options.offset ?? 0));
        return;
      }
      const request = await buildToolRequest(sql, options);
      if (options.check) {
        const response = await client.checkAnalytics(request, controller.signal);
        await writeReadOutput(response, options, checkRows(response), checkFooter(response, options));
        if (!response.valid) process.exitCode = 1;
        return;
      }
      const { response, text } = await client.runAnalytics(request, controller.signal);
      const footer = runFooter(response);
      await writeReadOutput(response, options, isTabular(options) ? runRows(response, text) : undefined, footer, text);
      if (!isCompleteRun(response)) {
        process.exitCode = 1;
        // --quiet drops the footer, and a table or CSV has no other way to say the rows are partial.
        if (options.quiet && isTabular(options)) console.error(footer);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      console.error('Interrupted. A run already started on the server still ends within its time limit.');
      process.exitCode = INTERRUPTED_EXIT_CODE;
    } finally {
      process.removeListener('SIGINT', interrupt);
    }
  }
}
