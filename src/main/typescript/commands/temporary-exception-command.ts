import { InvalidArgumentError, type Command } from 'commander';
import type { ICommand } from '../lib/command-registry.js';
import type { MergeConfiguration } from '../types.js';
import { createApiClient } from '../lib/api-client-factory.js';
import {
  DatadogQueryPredicateType,
  NewRelicQueryPredicateType,
  TemporaryExceptionListSource,
  TemporaryExceptionListState,
  TemporaryExceptionStatus,
  type SchemaCreateTemporaryException,
  type SchemaTemporaryException,
  type SchemaTemporaryExceptionList
} from '../openapi/openApiTypes.js';
import { enumOption, integerOption, readAction, readCommand, writeReadOutput,
  type ReadOutputOptions } from '../lib/investigation-output.js';
import { buildLanguageQueryPredicate, type LanguageQueryType } from '../lib/query-predicate.js';
import { parseDurationToMilliseconds } from '../lib/time-utils.js';

const MAX_PAGE_SIZE = 100;
const MAX_BACKFILL_LIMIT = 500_000;
const LIST_STATES: readonly TemporaryExceptionListState[] = Object.values(TemporaryExceptionListState);
const LIST_SOURCES: readonly TemporaryExceptionListSource[] = Object.values(TemporaryExceptionListSource);
const QUERY_TYPES: readonly LanguageQueryType[] = [
  DatadogQueryPredicateType.datadog_query,
  NewRelicQueryPredicateType.newrelic_query
];

interface JobOptions extends ReadOutputOptions {
  jobId: string;
}

interface ListOptions extends JobOptions {
  state?: TemporaryExceptionListState;
  source: TemporaryExceptionListSource[];
  ruleEngineName?: string;
  triggerId?: string;
  limit?: number;
  cursor?: string;
}

interface CreateOptions extends JobOptions {
  query: string;
  queryType?: LanguageQueryType;
  duration?: string;
  backfillLookback?: string;
  backfillLimit?: number;
  operation?: string;
  reason?: string;
}

interface ExtendOptions extends JobOptions {
  duration: string;
}

/** Parses the state a list shows; the API's own values are lower case, so any case is accepted. */
function stateOption(value: string): TemporaryExceptionListState {
  const found = LIST_STATES.find(candidate => candidate === value.toLowerCase());
  if (found === undefined) throw new InvalidArgumentError(`Expected one of ${LIST_STATES.join(', ')}`);
  return found;
}

/** Parses the query language of a typed query. */
function queryTypeOption(value: string): LanguageQueryType {
  const found = QUERY_TYPES.find(candidate => candidate === value.toLowerCase());
  if (found === undefined) throw new InvalidArgumentError(`Expected one of ${QUERY_TYPES.join(', ')}`);
  return found;
}

/** Checks an ISO-8601 duration up front and passes it on as typed, for the API to apply its limits to. */
function durationOption(value: string): string {
  try {
    parseDurationToMilliseconds(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
  return value;
}

/**
 * The query as the table shows it: the query text of a typed query, or the whole predicate. An exception
 * a trigger started has no query of its own, and shows the query of the rule that fired.
 */
function queryText(query: SchemaTemporaryException['query']): string | undefined {
  if (query === undefined) return undefined;
  return 'query' in query && typeof query.query === 'string' ? query.query : JSON.stringify(query);
}

/** One exception as a table row. The other formats keep the whole response. */
function rowOf(exception: SchemaTemporaryException): Record<string, unknown> {
  return {
    id: exception.id,
    status: exception.status,
    source: exception.source,
    operation: exception.operation,
    query: queryText(exception.query ?? exception.ruleQuery),
    startsAt: exception.startsAt,
    endsAt: exception.endsAt,
    endedAt: exception.endedAt,
    createdBy: exception.createdBy,
    reason: exception.reason
  };
}

function requireText(value: string, flag: string): string {
  if (!value.trim()) throw new Error(`${flag} must not be blank`);
  return value;
}

/** The request a create command makes. It must ask for a passthrough, a backfill, or both. */
function createRequestOf(options: CreateOptions): SchemaCreateTemporaryException {
  requireText(options.query, '--query');
  if (!options.duration && !options.backfillLookback) {
    throw new Error('Give --duration, --backfill-lookback, or both');
  }
  if (options.backfillLimit !== undefined && !options.backfillLookback) {
    throw new Error('--backfill-limit needs --backfill-lookback');
  }
  return {
    query: options.queryType
      ? buildLanguageQueryPredicate({ query: options.query, queryType: options.queryType })
      : options.query,
    ...(options.duration ? { passthrough: { duration: options.duration } } : {}),
    ...(options.backfillLookback
      ? {
        backfill: {
          lookback: options.backfillLookback,
          ...(options.backfillLimit === undefined ? {} : { limit: options.backfillLimit })
        }
      }
      : {}),
    ...(options.operation ? { operation: options.operation } : {}),
    ...(options.reason ? { reason: options.reason } : {})
  };
}

/** Registers `temporary-exception:list`, `:create`, `:extend` and `:end` for a pipeline's temporary exceptions. */
export class TemporaryExceptionCommand implements ICommand {
  addToProgram(program: Command, merge: MergeConfiguration): void {
    this.addList(program, merge);
    this.addCreate(program, merge);
    this.addExtend(program, merge);
    this.addEnd(program, merge);
  }

  private addList(program: Command, merge: MergeConfiguration): void {
    const command = readCommand(program, 'temporary-exception:list',
      'List a pipeline\'s temporary exceptions, its limits and the reducers that take them', 'table')
      .requiredOption('--job-id <id>', 'Pipeline (job) ID')
      .option('--state <state>', `Which exceptions to list: ${LIST_STATES.join(' or ')} (default active)`, stateOption)
      .option('--source <source>', 'With --state ended, only exceptions made by this source (USER, API or TRIGGER); repeat for several',
        (value: string, previous: TemporaryExceptionListSource[]) => [...previous, enumOption(LIST_SOURCES, value)], [])
      .option('--rule-engine-name <name>', 'With --state ended, only the exceptions of a trigger on the step with this name; give --trigger-id with it')
      .option('--trigger-id <id>', 'With --state ended, only the exceptions of the trigger with this ID; give --rule-engine-name with it')
      .option('--limit <number>', `With --state ended, the most exceptions in a page (1-${MAX_PAGE_SIZE}, default 50)`,
        integerOption(1, MAX_PAGE_SIZE))
      .option('--cursor <cursor>', 'With --state ended, the next-page cursor of the previous page; use it with the same filters');
    readAction(command, merge, async global => {
      const options = { ...global, ...command.opts<ListOptions>() };
      const result = await createApiClient(options).listTemporaryExceptions(requireText(options.jobId, '--job-id'), {
        state: options.state,
        source: options.source.length > 0 ? options.source : undefined,
        ruleEngineName: options.ruleEngineName,
        triggerId: options.triggerId,
        limit: options.limit,
        cursor: options.cursor
      });
      await writeReadOutput(result, options, result.exceptions.map(rowOf), listFooter(result));
    });
  }

  private addCreate(program: Command, merge: MergeConfiguration): void {
    const command = readCommand(program, 'temporary-exception:create',
      'Pass the logs a query matches through the reducer unreduced for a while, and optionally re-send recent ones')
      .requiredOption('--job-id <id>', 'Pipeline (job) ID')
      .requiredOption('--query <query>', 'The logs to pass through: a query string in the language of the pipeline\'s sources')
      .option('--query-type <type>', `Send --query as a typed query: ${QUERY_TYPES.join(' or ')}`, queryTypeOption)
      .option('--duration <duration>', 'How long, from now, the logs pass through unreduced (ISO-8601, such as PT30M or PT6H)', durationOption)
      .option('--backfill-lookback <duration>', 'Also re-send the logs the query matched this far back from now to the pipeline\'s vendors (ISO-8601)', durationOption)
      .option('--backfill-limit <number>', `With --backfill-lookback, the most logs to re-send (1-${MAX_BACKFILL_LIMIT}, default ${MAX_BACKFILL_LIMIT})`,
        integerOption(1, MAX_BACKFILL_LIMIT))
      .option('--operation <name>', 'The reducer that applies the exception; needed only when the pipeline has several (see temporary-exception:list)')
      .option('--reason <text>', 'Why the exception is needed, shown with it (up to 500 characters)');
    readAction(command, merge, async global => {
      const options = { ...global, ...command.opts<CreateOptions>() };
      const request = createRequestOf(options);
      const { created, exception } = await createApiClient(options)
        .createTemporaryException(requireText(options.jobId, '--job-id'), request);
      const backfillRequested = request.backfill !== undefined;
      await writeReadOutput({ created, backfillStarted: created && backfillRequested, exception }, options,
        [rowOf(exception)], createFooter(created, exception, backfillRequested));
    });
  }

  private addExtend(program: Command, merge: MergeConfiguration): void {
    const command = readCommand(program, 'temporary-exception:extend <exception-id>',
      'Make an active temporary exception last longer')
      .requiredOption('--job-id <id>', 'Pipeline (job) ID')
      .requiredOption('--duration <duration>', 'How long, from now, the exception lasts (ISO-8601, such as PT2H); never past the pipeline\'s limit', durationOption);
    readAction(command, merge, async global => {
      const options = { ...global, ...command.opts<ExtendOptions>() };
      const exception = await createApiClient(options).extendTemporaryException(
        requireText(options.jobId, '--job-id'), requireText(command.args[0] ?? '', '<exception-id>'),
        { duration: options.duration });
      await writeReadOutput(exception, options, [rowOf(exception)], `Temporary exception ${exception.id} now ends at ${exception.endsAt}.`);
    });
  }

  private addEnd(program: Command, merge: MergeConfiguration): void {
    const command = readCommand(program, 'temporary-exception:end <exception-id>',
      'End a temporary exception now')
      .requiredOption('--job-id <id>', 'Pipeline (job) ID');
    readAction(command, merge, async global => {
      const options = { ...global, ...command.opts<JobOptions>() };
      const exception = await createApiClient(options).endTemporaryException(
        requireText(options.jobId, '--job-id'), requireText(command.args[0] ?? '', '<exception-id>'));
      await writeReadOutput(exception, options, [rowOf(exception)], `Temporary exception ${exception.id} is ${exception.status}.`);
    });
  }
}

/**
 * The line under a list, which stays when the list is empty: the reducers a create can name, the limits
 * a create must stay within, and how to get the next page. Only exceptions that people and the API start
 * count toward the active maximum.
 */
function listFooter(result: SchemaTemporaryExceptionList): string {
  const { operations, policy, nextCursor } = result;
  const reducers = operations.length > 0
    ? `Reducers that take exceptions: ${operations.join(', ')}.`
    : 'No reducer in this pipeline takes temporary exceptions.';
  const next = nextCursor ? ` More: repeat the command with --cursor ${nextCursor}` : '';
  return `${result.exceptions.length} returned. ${reducers} An exception lasts at most ${policy.maxDuration}, `
    + `with a backfill of at most ${policy.maxBackfillLookback}. At most ${policy.maxActiveExceptions} started by `
    + `people or the API can be active at once; those a trigger starts do not count.${next}`;
}

/**
 * Says what a create did: made an exception, extended an active one, or only recorded a backfill. An
 * extension never backfills, so a requested backfill that came with one did not run, and the line says so.
 */
function createFooter(created: boolean, exception: SchemaTemporaryException, backfillRequested: boolean): string {
  if (!created) {
    const skipped = backfillRequested ? ' No backfill ran: an extension never backfills.' : '';
    return `Extended temporary exception ${exception.id}, which already matched this query; it now ends at ${exception.endsAt}.${skipped}`;
  }
  if (exception.status === TemporaryExceptionStatus.ENDED) {
    return `Recorded ${exception.id} with no passthrough: only the backfill runs, and nothing stays active.`;
  }
  return `Created temporary exception ${exception.id}; it ends at ${exception.endsAt}.`;
}
