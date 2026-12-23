// CLI API client using openapi-fetch with the same patterns as the frontend
import createClient from 'openapi-fetch'
import type { ApiPath, HttpMethod } from './api-request.js'
import {
  paths,
  TemporaryExceptionListSource,
  TemporaryExceptionListState,
  ReadDatadogType,
  ReadDataWarehouseType,
  ReadNewRelicType,
  ReadOtlpType,
  ReadS3DataWarehouseType,
  ReadSplunkType,
  ReadSumoType,
  SchemaCreateBackfillJob,
  SchemaCreateJob,
  SchemaCreateTemporaryException,
  SchemaDatasetCreate,
  SchemaDatasetRead,
  SchemaTableConfigRead,
  SchemaDatasetUpdate,
  SchemaExtendTemporaryException,
  SchemaItemsCollectionReadDatadog,
  SchemaItemsCollectionReadDataWarehouse,
  SchemaItemsCollectionReadJob,
  SchemaItemsCollectionReadNewRelic,
  SchemaItemsCollectionReadOtlp,
  SchemaItemsCollectionReadS3DataWarehouse,
  SchemaItemsCollectionReadSplunk,
  SchemaItemsCollectionReadSumo,
  SchemaItemsCollectionTemplate,
  SchemaReadDatadog,
  SchemaReadDataWarehouse,
  SchemaReadJob,
  SchemaReadNewRelic,
  SchemaParseQueryResponse,
  SchemaReadOtlp,
  SchemaReadS3DataWarehouse,
  SchemaReadSplunk,
  SchemaReadSumo,
  SchemaTemplate,
  SchemaTemporaryException,
  SchemaTemporaryExceptionList,
  SchemaUpdateJob,
  SchemaAnomalyHistoryPage,
  SchemaAnomalySummary,
  SchemaNotificationTarget,
  SchemaRuleTestLimits,
  SchemaRuleTestRun,
  SchemaRuleTestRunRequest,
  SchemaAnomalyRuleCheckRequest,
  SchemaAnomalyRuleCheckResponse
} from '@/openapi/openApiTypes'
import type {
  InvestigationSummaryStatus,
  SchemaAgentDetail, SchemaAgentRosterEntry, SchemaAgentSummary,
  SchemaInvestigationsList, SchemaInvestigationTranscript, SchemaTranscriptTurnsList,
  SchemaMemoryDetail, SchemaMemorySearchRequest, SchemaMemorySearchResponse
} from '@/openapi/openApiTypes'
import type {
  SchemaAnalyticsCheckResponse, SchemaAnalyticsDescribeRequest, SchemaAnalyticsDescribeResponse,
  SchemaAnalyticsRunResponse, SchemaAnalyticsToolRequest
} from '@/openapi/openApiTypes'
import { Auth, createAuth } from './auth-factory.js'
import {
  ApiClientConfig, IntegrationReadType,
  IntegrationTypeAndList,
  JobExecution,
  JobProcessing,
  JobState
} from '../types.js'

/**
 * Returns a copy of headers safe to log: bearer tokens are truncated so debug
 * output pasted into tickets / chat doesn't leak a usable credential.
 */
function redactSensitiveHeaders(headers: Headers): Record<string, string> {
  const result = Object.fromEntries(headers.entries());
  const auth = result.authorization;
  if (auth) {
    result.authorization = auth.replace(/(Bearer\s+\S{8})\S+/, '$1...[REDACTED]');
  }
  return result;
}

export interface RawRequestOptions {
  query?: [string, string][];
  body?: string;
  headers?: Record<string, string>;
}

export interface RawResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: string;
}

/** API error with response status and Retry-After metadata for retry logic. */
export class ApiError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Parse a `Retry-After` header (delay-seconds or HTTP-date) into milliseconds. */
function retryAfterMsFromResponse(response: Response | undefined): number | undefined {
  const header = response?.headers?.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(header);
  return Number.isNaN(dateMs) ? undefined : Math.max(0, dateMs - Date.now());
}

/** Formats a failed response as `HTTP <status>: <statusText>[ - <body>]` for the sync-job endpoints. */
function httpFailureMessage(response: Response, error: unknown): string {
  const body = typeof error === 'string' ? error : error === undefined ? '' : JSON.stringify(error);
  return `HTTP ${response.status}: ${response.statusText}${body ? ' - ' + body : ''}`;
}

/** Preserve HTTP diagnostics, including empty error bodies, for investigation reads. */
function requireReadData<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (!result.response.ok || result.data === undefined) {
    throw new ApiError(
      `HTTP ${result.response.status}: ${result.error === undefined ? 'Missing response data' : JSON.stringify(result.error)}`,
      result.response.status,
      retryAfterMsFromResponse(result.response)
    );
  }
  return result.data;
}

/** What creating a temporary exception did: made a new one, or extended an active one with the same query. */
export interface CreatedTemporaryException {
  created: boolean;
  exception: SchemaTemporaryException;
}

/**
 * Main API client for the Grepr CLI using openapi-fetch.
 * This follows the same patterns as the frontend API client.
 */
export class GreprApiClient {
  private config: ApiClientConfig;
  private client: ReturnType<typeof createClient<paths>>;
  private auth: Auth;

  constructor(config: ApiClientConfig) {
    this.config = config;

    // Create the fetch client with base configuration
    this.client = createClient<paths>({
      baseUrl: config.apiBaseUrl,
    });

    // Set up authentication
    this.auth = createAuth(config);

    // Add auth middleware
    // noinspection JSUnusedGlobalSymbols
    this.client.use({
      onRequest: async ({ request }) => {
        await this.authorizeRequest(request);
      },

      onResponse: async ({ response }) => {
        this.logResponse(response);
      }
    });
  }

  /**
   * Adds auth headers to a request and debug-logs it (redacted): the one place the bearer token is
   * attached, shared by the typed client's middleware and {@link rawRequest}.
   */
  private async authorizeRequest(request: Request): Promise<void> {
    const headers = await this.auth.getAuthHeaders(request.signal);
    Object.entries(headers).forEach(([key, value]) => {
      request.headers.set(key, value);
    });
    if (this.config.debug) {
      console.error('Request:', request.method, request.url);
      console.error('Headers:', redactSensitiveHeaders(request.headers));
    }
  }

  private logResponse(response: Response): void {
    if (this.config.debug) {
      console.error('Response:', response.status, response.url);
    }
  }

  /**
   * Sends an arbitrary request relative to the API base URL (e.g. `/v1/jobs`) with the same auth and
   * debug redaction as the typed client. Used by `grepr api`; `path` must come from its endpoint
   * parser. The body is returned as the exact text received, success or not.
   */
  async rawRequest(method: HttpMethod, path: ApiPath, options: RawRequestOptions = {}): Promise<RawResponse> {
    // The base URL is joined to the path as text, so anything but an absolute path could change the
    // host the token is sent to. ApiPath already guarantees this; keep the invariant local too.
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new Error(`rawRequest needs an absolute API path, got "${path}"`);
    }
    const baseUrl = this.config.apiBaseUrl.replace(/\/+$/, '');
    const query = new URLSearchParams(options.query ?? []).toString();
    const request = new Request(`${baseUrl}${path}${query ? `?${query}` : ''}`, {
      method,
      headers: options.headers,
      body: options.body,
    });
    await this.authorizeRequest(request);
    // grepr api sends paths the generated client can't name. The token is still attached and
    // redacted only by authorizeRequest, the same code the typed client's middleware runs.
    // eslint-disable-next-line no-restricted-globals
    const response = await fetch(request);
    this.logResponse(response);
    return {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: await response.text(),
    };
  }

  /**
   * Get the underlying openapi-fetch client for direct access.
   * This allows for full flexibility while maintaining type safety.
   */
  getClient(): ReturnType<typeof createClient<paths>> {
    return this.client;
  }

  async listAgentRoster(): Promise<SchemaAgentRosterEntry[]> {
    return requireReadData(await this.client.GET('/v1/agents/roster'));
  }

  async listAgents(): Promise<SchemaAgentSummary[]> {
    return requireReadData(await this.client.GET('/v1/agents'));
  }

  async getAgent(id: string): Promise<SchemaAgentDetail> {
    return requireReadData(await this.client.GET('/v1/agents/{id}', { params: { path: { id } } }));
  }

  async listInvestigations(id: string, query: {
    page?: number; pageSize?: number; statuses?: InvestigationSummaryStatus[];
  }): Promise<SchemaInvestigationsList> {
    return requireReadData(await this.client.GET('/v1/agents/{id}/investigations', {
      params: { path: { id }, query },
      querySerializer: { array: { style: 'form', explode: true } }
    }));
  }

  /** Metadata only; transcript messages are read separately with getInvestigationTurns. */
  async getInvestigation(investigationId: string, signal?: AbortSignal): Promise<SchemaInvestigationTranscript> {
    return requireReadData(await this.client.GET('/v1/investigations/{investigationId}/transcript', {
      params: { path: { investigationId } }, signal
    }));
  }

  async getInvestigationTurns(investigationId: string, afterSeq: number, pageSize: number,
    signal?: AbortSignal): Promise<SchemaTranscriptTurnsList> {
    return requireReadData(await this.client.GET('/v1/investigations/{investigationId}/turns', {
      params: { path: { investigationId }, query: { afterSeq, pageSize } }, signal
    }));
  }

  async searchInvestigationMemory(body: SchemaMemorySearchRequest): Promise<SchemaMemorySearchResponse> {
    return requireReadData(await this.client.POST('/v1/agent-memory/search', { body }));
  }

  async getInvestigationMemory(memoryId: string): Promise<SchemaMemoryDetail> {
    return requireReadData(await this.client.GET('/v1/agent-memory/{memoryId}', {
      params: { path: { memoryId } }
    }));
  }

  // Job Management Methods
  async listJobs(params?: {
    since?: string;
    execution?: JobExecution;
    processing?: JobProcessing;
    latest?: boolean;
    state?: JobState[];
    name?: string[];
    id?: string[];
    includeGraph?: boolean;
  }): Promise<SchemaItemsCollectionReadJob | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/jobs', {
      ...(params && {
        params: {
          query: params,
        }
      })
    });

    if (error) {
      throw new Error(`Failed to list jobs: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getJob(id: string, version?: number, resolved?: boolean): Promise<SchemaReadJob | undefined> {
    const queryparams: { version?: number; resolved?: boolean } = {};
    if (version !== undefined) queryparams.version = version;
    if (resolved !== undefined) queryparams.resolved = resolved;

    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/jobs/{id}', {
      params: {
        path: { id },
        ...(Object.keys(queryparams).length > 0 && { query: queryparams })
      },
    });

    if (error) {
      throw new Error(`Failed to get job ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  /**
   * Fetches the template version a template operation names, or the latest when it names none (a
   * built-in, whose version the pipeline's image decides).
   */
  async getTemplate(id: string, version?: number): Promise<SchemaTemplate> {
    const { data, error } = await this.client.GET('/v1/templates/{id}', {
      params: {
        path: { id },
        query: version == null ? { latest: true } : { version }
      }
    });

    if (error) {
      throw new Error(`Failed to get template ${id} version ${version}: ${JSON.stringify(error)}`);
    }

    // The API returns an ItemsCollection even though its generated response type is SchemaTemplate.
    const response: SchemaTemplate | SchemaItemsCollectionTemplate | undefined = data;
    if (response == null || !('items' in response) || !Array.isArray(response.items)) {
      throw new Error(`Template ${id} version ${version} returned an invalid response`);
    }

    const template = response.items[0];
    if (!template) {
      throw new Error(`Template ${id} version ${version} not found`);
    }
    return template;
  }

  async createAsyncJob(job: SchemaCreateJob): Promise<SchemaReadJob | undefined> {
    const { data, error } = await this.client.POST('/v1/jobs/async', {
      body: job,
    });

    if (error) {
      throw new Error(`Failed to create job: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async createBackfillJob(
    request: SchemaCreateBackfillJob
  ): Promise<SchemaReadJob | undefined> {
    const { data, error, response } = await this.client.POST('/v1/jobs/backfills', {
      body: request,
    });

    if (!response?.ok) {
      const detail = error === undefined || error === null || error === ''
        ? ''
        : `: ${JSON.stringify(error)}`;
      throw new ApiError(
        `Failed to create backfill job (HTTP ${response?.status ?? 'no response'})${detail}`,
        response?.status,
        retryAfterMsFromResponse(response)
      );
    }

    return data;
  }

  async updateJob(id: string, job: SchemaUpdateJob, rollbackEnabled = true): Promise<SchemaReadJob | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error, response } = await this.client.PUT('/v1/jobs/{id}', {
      params: {
        path: { id },
        query: { rollbackEnabled },
      },
      body: job,
    });

    if (error) {
      throw new ApiError(
        `Failed to update job ${id}: ${JSON.stringify(error)}`,
        response?.status,
        retryAfterMsFromResponse(response),
      );
    }

    return data;
  }

  async deleteJob(id: string): Promise<void> {
    // noinspection TypeScriptValidateTypes
    const { error } = await this.client.DELETE('/v1/jobs/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to delete job ${id}: ${JSON.stringify(error)}`);
    }
  }

  // Temporary Exception Methods

  /** Lists a pipeline's active temporary exceptions, or one page of its ended ones. */
  async listTemporaryExceptions(jobId: string, query: {
    state?: TemporaryExceptionListState;
    source?: TemporaryExceptionListSource[];
    ruleEngineName?: string;
    triggerId?: string;
    limit?: number;
    cursor?: string;
  } = {}): Promise<SchemaTemporaryExceptionList> {
    return requireReadData(await this.client.GET('/v1/jobs/{jobId}/temporary-exceptions', {
      params: { path: { jobId }, query },
      querySerializer: { array: { style: 'form', explode: true } }
    }));
  }

  /**
   * Creates a temporary exception. The API answers 201 for a new one and 200 when an active exception
   * with the same operation and query was extended instead.
   */
  async createTemporaryException(
    jobId: string,
    request: SchemaCreateTemporaryException
  ): Promise<CreatedTemporaryException> {
    const result = await this.client.POST('/v1/jobs/{jobId}/temporary-exceptions', {
      params: { path: { jobId } },
      body: request
    });
    return { created: result.response.status === 201, exception: requireReadData(result) };
  }

  /** Makes an active temporary exception last longer. */
  async extendTemporaryException(
    jobId: string,
    exceptionId: string,
    request: SchemaExtendTemporaryException
  ): Promise<SchemaTemporaryException> {
    return requireReadData(await this.client.POST('/v1/jobs/{jobId}/temporary-exceptions/{exceptionId}/extend', {
      params: { path: { jobId, exceptionId } },
      body: request
    }));
  }

  /** Ends a temporary exception now. Ending one that has ended changes nothing. */
  async endTemporaryException(jobId: string, exceptionId: string): Promise<SchemaTemporaryException> {
    return requireReadData(await this.client.POST('/v1/jobs/{jobId}/temporary-exceptions/{exceptionId}/end', {
      params: { path: { jobId, exceptionId } }
    }));
  }

  // Metrics pipeline anomaly rules and anomalies

  /** Checks an anomaly rule the way a pipeline save compiles it. */
  async checkAnomalyRule(request: SchemaAnomalyRuleCheckRequest): Promise<SchemaAnomalyRuleCheckResponse> {
    return requireReadData(await this.client.POST('/v1/anomaly-rules/check', { body: request }));
  }

  async getRuleTestLimits(): Promise<SchemaRuleTestLimits> {
    return requireReadData(await this.client.GET('/v1/metrics/anomaly-rules/test-limits'));
  }

  async startRuleTest(request: SchemaRuleTestRunRequest): Promise<SchemaRuleTestRun> {
    return requireReadData(await this.client.POST('/v1/metrics/anomaly-rules/test-runs', { body: request }));
  }

  async getRuleTest(id: string): Promise<SchemaRuleTestRun> {
    return requireReadData(
      await this.client.GET('/v1/metrics/anomaly-rules/test-runs/{id}', { params: { path: { id } } }));
  }

  async getAnomalySummary(pipelineId: string, query: { from?: string; to?: string }): Promise<SchemaAnomalySummary> {
    return requireReadData(await this.client.GET('/v1/pipelines/{pipelineId}/anomalies/summary',
      { params: { path: { pipelineId }, query } }));
  }

  async getAnomalyHistory(pipelineId: string, query: {
    state?: string; from?: string; to?: string; rule?: string[]; key?: string; cursor?: string; limit?: number;
  }): Promise<SchemaAnomalyHistoryPage> {
    return requireReadData(await this.client.GET('/v1/pipelines/{pipelineId}/anomalies/history',
      { params: { path: { pipelineId }, query } }));
  }

  async listNotificationTargets(): Promise<SchemaNotificationTarget[]> {
    const collection = requireReadData(await this.client.GET('/v1/notification-targets'));
    return collection.items ?? [];
  }

  // Dataset Management Methods
  async listDatasets(): Promise<SchemaDatasetRead[] | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/datasets');

    if (error) {
      throw new Error(`Failed to list datasets: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getDataset(id: string): Promise<SchemaDatasetRead | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/datasets/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to get dataset ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getDatasetTableConfig(id: string, tableKey: string): Promise<SchemaTableConfigRead | undefined> {
    const { data, error } = await this.client.GET('/v1/datasets/{id}/{tableKey}/config', {
      params: {
        path: { id, tableKey },
      },
    });

    if (error) {
      throw new Error(`Failed to get ${tableKey} config for dataset ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async createDataset(dataset: SchemaDatasetCreate): Promise<SchemaDatasetRead | undefined> {
    const { data, error } = await this.client.POST('/v1/datasets', {
      body: dataset,
    });

    if (error) {
      throw new Error(`Failed to create dataset: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async updateDataset(id: string, dataset: SchemaDatasetUpdate): Promise<SchemaDatasetRead | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.PUT('/v1/datasets/{id}', {
      params: {
        path: { id },
      },
      body: dataset,
    });

    if (error) {
      throw new Error(`Failed to update dataset ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async deleteDataset(id: string): Promise<void> {
    const { error } = await this.client.DELETE('/v1/datasets/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to delete dataset ${id}: ${JSON.stringify(error)}`);
    }
  }

  // Integration Management Methods

  // Datadog Integration Methods
  async listDatadogIntegrations(): Promise<SchemaItemsCollectionReadDatadog | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/datadog');

    if (error) {
      throw new Error(`Failed to list Datadog integrations: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getDatadogIntegration(id: string): Promise<SchemaReadDatadog | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/datadog/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to get Datadog integration ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  // Data Warehouse Integration Methods
  async listDataWarehouseIntegrations(): Promise<SchemaItemsCollectionReadDataWarehouse | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/data-warehouse');

    if (error) {
      throw new Error(`Failed to list Data Warehouse integrations: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getDataWarehouseIntegration(id: string): Promise<SchemaReadDataWarehouse | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/data-warehouse/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to get Data Warehouse integration ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  // S3 Data Warehouse Integration Methods
  async listS3DataWarehouseIntegrations(): Promise<SchemaItemsCollectionReadS3DataWarehouse | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/s3-data-warehouse');

    if (error) {
      throw new Error(`Failed to list S3 Data Warehouse integrations: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getS3DataWarehouseIntegration(id: string): Promise<SchemaReadS3DataWarehouse | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/s3-data-warehouse/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to get S3 Data Warehouse integration ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  // New Relic Integration Methods
  async listNewRelicIntegrations(): Promise<SchemaItemsCollectionReadNewRelic | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/newrelic');

    if (error) {
      throw new Error(`Failed to list New Relic integrations: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getNewRelicIntegration(id: string): Promise<SchemaReadNewRelic | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/newrelic/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to get New Relic integration ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  // OTLP Integration Methods
  async listOtlpIntegrations(): Promise<SchemaItemsCollectionReadOtlp | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/otlp');

    if (error) {
      throw new Error(`Failed to list OTLP integrations: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getOtlpIntegration(id: string): Promise<SchemaReadOtlp | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/otlp/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to get OTLP integration ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  // Splunk Integration Methods
  async listSplunkIntegrations(): Promise<SchemaItemsCollectionReadSplunk | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/splunk');

    if (error) {
      throw new Error(`Failed to list Splunk integrations: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getSplunkIntegration(id: string): Promise<SchemaReadSplunk | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/splunk/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to get Splunk integration ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  // Sumo Logic Integration Methods
  async listSumoIntegrations(): Promise<SchemaItemsCollectionReadSumo | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/sumo');

    if (error) {
      throw new Error(`Failed to list Sumo Logic integrations: ${JSON.stringify(error)}`);
    }

    return data;
  }

  async getSumoIntegration(id: string): Promise<SchemaReadSumo | undefined> {
    // noinspection TypeScriptValidateTypes
    const { data, error } = await this.client.GET('/v1/integrations/sumo/{id}', {
      params: {
        path: { id },
      },
    });

    if (error) {
      throw new Error(`Failed to get Sumo Logic integration ${id}: ${JSON.stringify(error)}`);
    }

    return data;
  }

  // Helper methods for generic integration operations
  async getAllIntegrations(): Promise<IntegrationTypeAndList<IntegrationReadType>[]> {
    return [
      { type: ReadDatadogType.datadog, items: (await this.listDatadogIntegrations())?.items || [] },
      {
        type: ReadDataWarehouseType.data_warehouse,
        items: (await this.listDataWarehouseIntegrations())?.items || []
      },
      {
        type: ReadS3DataWarehouseType.s3_data_warehouse,
        items: (await this.listS3DataWarehouseIntegrations())?.items || []
      },
      { type: ReadNewRelicType.newrelic, items: (await this.listNewRelicIntegrations())?.items || [] },
      { type: ReadOtlpType.otlp, items: (await this.listOtlpIntegrations())?.items || [] },
      { type: ReadSplunkType.splunk, items: (await this.listSplunkIntegrations())?.items || [] },
      { type: ReadSumoType.sumo, items: (await this.listSumoIntegrations())?.items || [] },
    ];
  }

  async getIntegrationById(id: string): Promise<IntegrationReadType | null> {
    const getMethods = [
      { type: ReadDatadogType.datadog, getMethod: this.getDatadogIntegration.bind(this) },
      { type: ReadDataWarehouseType.data_warehouse, getMethod: this.getDataWarehouseIntegration.bind(this) },
      { type: ReadS3DataWarehouseType.s3_data_warehouse, getMethod: this.getS3DataWarehouseIntegration.bind(this) },
      { type: ReadNewRelicType.newrelic, getMethod: this.getNewRelicIntegration.bind(this) },
      { type: ReadOtlpType.otlp, getMethod: this.getOtlpIntegration.bind(this) },
      { type: ReadSplunkType.splunk, getMethod: this.getSplunkIntegration.bind(this) },
      { type: ReadSumoType.sumo, getMethod: this.getSumoIntegration.bind(this) },
    ];

    for (const { type, getMethod } of getMethods) {
      try {
        const integration = await getMethod(id) as IntegrationReadType | undefined;
        if (integration !== undefined) {
          return integration;
        }
      } catch {
        // Continue trying other types
        if (this.config.debug) {
          console.error(`Info: Integration with ID "${id}" not found in type "${type}". Trying next type.`);
        }
      }
    }

    return null;
  }

  async sendHeartbeat(heartbeatToken: string): Promise<void> {
    // The token is sent as the raw body, not JSON-encoded, so bypass the default serializer.
    const { error, response } = await this.client.POST('/v1/jobs/sync/heartbeat', {
      body: heartbeatToken,
      bodySerializer: body => body,
    });

    if (!response.ok) {
      throw new Error(`Failed to send heartbeat: ${httpFailureMessage(response, error)}`);
    }
  }

  async lookupDataset(nameOrId: string): Promise<SchemaDatasetRead | undefined> {
    // If the input looks like a dataset ID, try direct lookup first
    if (/^[a-zA-Z0-9_-]+$/.test(nameOrId) && nameOrId.length > 5) {
      try {
        return await this.getDataset(nameOrId);
      } catch {
        // If direct lookup fails, fall through to name search
      }
    }

    // Search by name
    const datasets = await this.listDatasets();
    if (!datasets) {
      throw new Error('Failed to retrieve datasets list');
    }

    const matchingDataset = datasets.find((dataset) => dataset.name === nameOrId);

    if (!matchingDataset) {
      throw new Error(`Dataset not found: "${nameOrId}". Available datasets: ${datasets.map((d: SchemaDatasetRead) => d.name).join(', ')}`);
    }

    return matchingDataset;
  }

  /** Lists datasets, a dataset's tables and limits, a table's fields, functions or reserved words. Scans no data. */
  async describeAnalytics(body: SchemaAnalyticsDescribeRequest, signal?: AbortSignal): Promise<SchemaAnalyticsDescribeResponse> {
    return requireReadData(await this.client.POST('/v1/query/analytics/describe', { body, signal }));
  }

  /** Checks an analytics query against its dataset and limits without running it. Scans no data. */
  async checkAnalytics(body: SchemaAnalyticsToolRequest, signal?: AbortSignal): Promise<SchemaAnalyticsCheckResponse> {
    return requireReadData(await this.client.POST('/v1/query/analytics/check', { body, signal }));
  }

  /**
   * Runs an analytics query once within the agent limits; a run that started answers 200 with its
   * summary. Also returns the body as sent, since parsing it rounds integers past 2^53 in the rows.
   */
  async runAnalytics(body: SchemaAnalyticsToolRequest, signal?: AbortSignal):
    Promise<{ response: SchemaAnalyticsRunResponse; text: string }> {
    const text = requireReadData(await this.client.POST('/v1/query/analytics/run', { body, signal, parseAs: 'text' }));
    return { response: JSON.parse(text) as SchemaAnalyticsRunResponse, text };
  }

  async validateSql(sql: string): Promise<SchemaParseQueryResponse | undefined> {
    // The endpoint consumes the SQL as a plain-string body. openapi-fetch's
    // default JSON serializer would wrap it in quotes (`"SELECT ..."`), which the
    // Flink parser rejects with a leading-quote error — so send raw text/plain.
    const { data, error } = await this.client.POST('/v1/validation/sql/flink', {
      body: sql,
      bodySerializer: body => body,
      headers: { 'Content-Type': 'text/plain' },
    });
    if (error) throw new Error(`Failed to validate SQL: ${JSON.stringify(error)}`);
    return data;
  }

  /**
   * POST a job to `/v1/jobs/sync` and stream the NDJSON response.
   *
   * @param signal optional AbortSignal; aborting it (e.g. a draft's
   *   max-duration cap) ends the returned stream cleanly rather than erroring,
   *   so partial output already received is preserved.
   */
  async submitSyncJob(jobDefinition: SchemaCreateJob, signal?: AbortSignal): Promise<NodeJS.ReadableStream> {
    const { data: webStream, error, response } = await this.client.POST('/v1/jobs/sync', {
      body: jobDefinition,
      parseAs: 'stream',
      signal,
      // eslint-disable-next-line no-restricted-globals -- Node drops a GC'd Request's signal link
      fetch: request => fetch(request, { signal }),
    });

    if (!response.ok) {
      throw new Error(httpFailureMessage(response, error));
    }

    if (!webStream) {
      throw new Error('No response body received');
    }

    // Convert Web ReadableStream to Node.js ReadableStream
    const { Readable } = await import('stream');

    // Create a Node.js readable stream from the web stream
    const nodeStream = new Readable({
      read(): void {
        // This will be handled by the async conversion
      }
    });

    // Convert the web stream to node stream manually
    const reader = webStream.getReader();

    const pump = async (): Promise<void> => {
      try {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            nodeStream.push(null); // End the stream
            break;
          }
          nodeStream.push(Buffer.from(value as ArrayLike<number>));
        }
      } catch (error) {
        // An intentional abort (the caller hit its max-duration cap) is a clean
        // stop, not a failure: end the stream so already-streamed records are
        // treated as a successful partial draft.
        if (signal?.aborted) {
          nodeStream.push(null);
        } else {
          nodeStream.destroy(error as Error);
        }
      }
    };

    pump();

    return nodeStream;
  }
}
