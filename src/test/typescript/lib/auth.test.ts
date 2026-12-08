import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import { once } from 'events';
import { Agent, createServer, get } from 'http';
import { connect } from 'net';
import os from 'os';
import path from 'path';
import type { ApiClientConfig } from '../../../main/typescript/types.js';

const mockPathExists = vi.fn();
const mockReadJson = vi.fn();
const mockEnsureDir = vi.fn();
const mockWriteJson = vi.fn();
const mockRemove = vi.fn();

vi.mock('fs-extra', () => ({
  default: {
    pathExists: mockPathExists,
    readJson: mockReadJson,
    ensureDir: mockEnsureDir,
    writeJson: mockWriteJson,
    remove: mockRemove,
  },
}));

const mockAxiosPost = vi.fn();

vi.mock('axios', () => ({
  default: {
    post: mockAxiosPost,
  },
}));

const { ClientCredentialsAuth, GreprAuth, NoAuth, respondAndClose } = await import('../../../main/typescript/lib/auth.js');

const BASE_CONFIG: ApiClientConfig = {
  orgName: 'test-org',
  apiBaseUrl: 'https://test.app.grepr.ai/api',
  authBaseUrl: 'https://auth.grepr.ai',
  authMethod: 'client-credentials',
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  authCache: true,
  browser: true,
  debug: false,
};

function validToken(accessToken = 'cached-access-token') {
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: 86400,
    expires_at: Date.now() + 60 * 60 * 1000,
  };
}

function expiredToken(accessToken = 'expired-access-token') {
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: 86400,
    expires_at: Date.now() - 60 * 60 * 1000,
  };
}

function mockAuth0Success(accessToken = 'fresh-access-token') {
  mockAxiosPost.mockResolvedValueOnce({
    data: {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 86400,
    },
  });
}

function mockAuth0Failure(description = 'invalid client') {
  mockAxiosPost.mockRejectedValueOnce({
    response: { data: { error_description: description } },
    message: 'Request failed',
  });
}

function mockDiskTokenFound(token: object) {
  mockPathExists.mockResolvedValueOnce(true);
  mockReadJson.mockResolvedValueOnce(token);
}

function mockDiskTokenMissing() {
  mockPathExists.mockResolvedValueOnce(false);
}

function mockDiskWriteSuccess() {
  mockEnsureDir.mockResolvedValueOnce(undefined);
  mockWriteJson.mockResolvedValueOnce(undefined);
}

describe('ClientCredentialsAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('constructor', () => {
    it('test_constructor_missingClientSecret_shouldThrow', () => {
      const configWithoutSecret: ApiClientConfig = { ...BASE_CONFIG, clientSecret: undefined };
      expect(() => new ClientCredentialsAuth(configWithoutSecret)).toThrow(
        'Client secret is required for client-credentials authentication. Use --client-secret option.'
      );
    });

    it('test_constructor_withClientSecret_shouldNotThrow', () => {
      expect(() => new ClientCredentialsAuth(BASE_CONFIG)).not.toThrow();
    });
  });

  describe('getAuthHeaders', () => {
    it('test_getAuthHeaders_validInMemoryToken_shouldReturnWithoutAnyIO', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      mockAuth0Success('first-token');
      mockDiskTokenMissing();
      mockDiskWriteSuccess();

      await auth.getAuthHeaders();

      vi.clearAllMocks();

      const headers = await auth.getAuthHeaders();

      expect(headers).toEqual({ Authorization: 'Bearer first-token' });
      expect(mockAxiosPost).not.toHaveBeenCalled();
      expect(mockPathExists).not.toHaveBeenCalled();
      expect(mockWriteJson).not.toHaveBeenCalled();
    });

    it('test_getAuthHeaders_expiredInMemoryValidDisk_shouldUseDiskTokenWithoutCallingAuth0', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      const diskToken = validToken('disk-access-token');
      mockDiskTokenFound(diskToken);

      const headers = await auth.getAuthHeaders();

      expect(headers).toEqual({ Authorization: 'Bearer disk-access-token' });
      expect(mockAxiosPost).not.toHaveBeenCalled();
      expect(mockPathExists).toHaveBeenCalledTimes(1);
    });

    it('test_getAuthHeaders_expiredInMemoryExpiredDisk_shouldCallAuth0AndSaveToDisk', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      mockDiskTokenFound(expiredToken());
      mockAuth0Success('fresh-from-auth0');
      mockDiskWriteSuccess();

      const headers = await auth.getAuthHeaders();

      expect(headers).toEqual({ Authorization: 'Bearer fresh-from-auth0' });
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      expect(mockEnsureDir).toHaveBeenCalledTimes(1);
      expect(mockWriteJson).toHaveBeenCalledTimes(1);
    });

    it('test_getAuthHeaders_noCacheFile_shouldCallAuth0AndSaveToDisk', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      mockDiskTokenMissing();
      mockAuth0Success('brand-new-token');
      mockDiskWriteSuccess();

      const headers = await auth.getAuthHeaders();

      expect(headers).toEqual({ Authorization: 'Bearer brand-new-token' });
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      expect(mockPathExists).toHaveBeenCalledTimes(1);
      expect(mockEnsureDir).toHaveBeenCalledTimes(1);
      expect(mockWriteJson).toHaveBeenCalledTimes(1);

      const [, savedToken] = mockWriteJson.mock.calls[0] as [string, object];
      expect(savedToken).toMatchObject({ access_token: 'brand-new-token' });
    });

    it('test_getAuthHeaders_authCacheDisabled_shouldSkipDiskReadAndWrite', async () => {
      const noCacheConfig: ApiClientConfig = { ...BASE_CONFIG, authCache: false };
      const auth = new ClientCredentialsAuth(noCacheConfig);

      mockAuth0Success('no-cache-token');

      const headers = await auth.getAuthHeaders();

      expect(headers).toEqual({ Authorization: 'Bearer no-cache-token' });
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      expect(mockPathExists).not.toHaveBeenCalled();
      expect(mockEnsureDir).not.toHaveBeenCalled();
      expect(mockWriteJson).not.toHaveBeenCalled();
    });

    it('test_getAuthHeaders_auth0BaseUrl_shouldExchangeJsonAtOauthTokenEndpoint', async () => {
      const auth = new ClientCredentialsAuth({ ...BASE_CONFIG, authCache: false });

      mockAuth0Success('auth0-token');

      await auth.getAuthHeaders();

      expect(mockAxiosPost).toHaveBeenCalledWith(
        'https://auth.grepr.ai/oauth/token',
        {
          client_id: 'test-client-id',
          client_secret: 'test-client-secret',
          audience: 'service',
          grant_type: 'client_credentials',
        },
        { headers: { 'Content-Type': 'application/json' } }
      );
    });

    it('test_getAuthHeaders_auth0Failure_shouldPropagateErrorWithEndpoint', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      mockDiskTokenMissing();
      mockAuth0Failure('invalid_client: client credentials are invalid');

      await expect(auth.getAuthHeaders()).rejects.toThrow(
        'Client credentials token exchange failed at https://auth.grepr.ai/oauth/token: ' +
          'invalid_client: client credentials are invalid'
      );
    });

    it('test_getAuthHeaders_auth0FailureWithStatusAndErrorCode_shouldIncludeBoth', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      mockDiskTokenMissing();
      mockAxiosPost.mockRejectedValueOnce({
        response: { status: 401, data: { error: 'access_denied' } },
        message: 'Request failed with status code 401',
      });

      await expect(auth.getAuthHeaders()).rejects.toThrow(
        'Client credentials token exchange failed (HTTP 401) at https://auth.grepr.ai/oauth/token: access_denied'
      );
    });

    it('test_getAuthHeaders_auth0FailureGenericError_shouldPropagateMessage', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      mockDiskTokenMissing();
      mockAxiosPost.mockRejectedValueOnce(new Error('Network timeout'));

      await expect(auth.getAuthHeaders()).rejects.toThrow(
        'Client credentials token exchange failed at https://auth.grepr.ai/oauth/token: Network timeout'
      );
    });

    it('test_getAuthHeaders_diskReadError_shouldFallThroughToAuth0', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      mockPathExists.mockResolvedValueOnce(true);
      mockReadJson.mockRejectedValueOnce(new Error('Permission denied'));
      mockAuth0Success('fallback-token');
      mockDiskWriteSuccess();

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const headers = await auth.getAuthHeaders();

      expect(headers).toEqual({ Authorization: 'Bearer fallback-token' });
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      expect(consoleSpy).toHaveBeenCalledWith(
        'Failed to load cached M2M token:',
        'Permission denied'
      );

      consoleSpy.mockRestore();
    });

    it('test_getAuthHeaders_diskWriteError_shouldStillReturnToken', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      mockDiskTokenMissing();
      mockAuth0Success('token-despite-write-error');
      mockEnsureDir.mockRejectedValueOnce(new Error('Disk full'));

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const headers = await auth.getAuthHeaders();

      expect(headers).toEqual({ Authorization: 'Bearer token-despite-write-error' });
      expect(consoleSpy).toHaveBeenCalledWith(
        'Failed to save M2M token to cache:',
        'Disk full'
      );

      consoleSpy.mockRestore();
    });

    it('test_getAuthHeaders_diskTokenUsed_shouldUpdateInMemoryCacheForSubsequentCalls', async () => {
      const auth = new ClientCredentialsAuth(BASE_CONFIG);

      const diskToken = validToken('disk-token');
      mockDiskTokenFound(diskToken);

      await auth.getAuthHeaders();

      vi.clearAllMocks();

      const headers = await auth.getAuthHeaders();

      expect(headers).toEqual({ Authorization: 'Bearer disk-token' });
      expect(mockAxiosPost).not.toHaveBeenCalled();
      expect(mockPathExists).not.toHaveBeenCalled();
    });
  });
});

describe('ClientCredentialsAuth login and logout', () => {
  const cachePath = path.join(os.homedir(), '.grepr', 'auth', 'test-client-id-m2m.json');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('test_login_cacheDisabled_shouldFetchFreshTokenAndWriteCache', async () => {
    const auth = new ClientCredentialsAuth({ ...BASE_CONFIG, authCache: false });
    mockAuth0Success('login-token');
    mockDiskWriteSuccess();

    await auth.login();

    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    expect(mockPathExists).not.toHaveBeenCalled();
    expect(mockWriteJson).toHaveBeenCalledWith(
      cachePath, expect.objectContaining({ access_token: 'login-token' }), { spaces: 2, mode: 0o600 });
  });

  it('test_login_validDiskToken_shouldStillFetchFreshToken', async () => {
    const auth = new ClientCredentialsAuth(BASE_CONFIG);
    mockAuth0Success('login-token');
    mockDiskWriteSuccess();

    await auth.login();

    expect(mockReadJson).not.toHaveBeenCalled();
    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    const headers = await auth.getAuthHeaders();
    expect(headers).toEqual({ Authorization: 'Bearer login-token' });
    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
  });

  it('test_login_auth0Failure_shouldThrowWithoutWritingCache', async () => {
    const auth = new ClientCredentialsAuth(BASE_CONFIG);
    mockAuth0Failure('invalid client');

    await expect(auth.login()).rejects.toThrow('invalid client');
    expect(mockWriteJson).not.toHaveBeenCalled();
  });

  it('test_login_diskWriteError_shouldThrow', async () => {
    const auth = new ClientCredentialsAuth(BASE_CONFIG);
    mockAuth0Success();
    mockEnsureDir.mockResolvedValueOnce(undefined);
    mockWriteJson.mockRejectedValueOnce(new Error('EACCES'));

    await expect(auth.login()).rejects.toThrow('EACCES');
  });

  it('test_logout_cacheFileExists_shouldRemoveItAndReturnTrue', async () => {
    const auth = new ClientCredentialsAuth(BASE_CONFIG);
    mockPathExists.mockResolvedValueOnce(true);
    mockRemove.mockResolvedValueOnce(undefined);

    expect(await auth.logout()).toBe(true);
    expect(mockRemove).toHaveBeenCalledWith(cachePath);
  });

  it('test_logout_noCacheFile_shouldReturnFalseWithoutRemoving', async () => {
    const auth = new ClientCredentialsAuth(BASE_CONFIG);
    mockDiskTokenMissing();

    expect(await auth.logout()).toBe(false);
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('test_logout_afterLogin_shouldDropInMemoryToken', async () => {
    const auth = new ClientCredentialsAuth({ ...BASE_CONFIG, authCache: false });
    mockAuth0Success('first-token');
    mockDiskWriteSuccess();
    await auth.login();
    mockPathExists.mockResolvedValueOnce(true);
    mockRemove.mockResolvedValueOnce(undefined);
    await auth.logout();
    mockAuth0Success('second-token');

    const headers = await auth.getAuthHeaders();

    expect(headers).toEqual({ Authorization: 'Bearer second-token' });
  });
});

describe('GreprAuth login and logout', () => {
  const OAUTH_CONFIG: ApiClientConfig = { ...BASE_CONFIG, authMethod: 'oauth', clientSecret: undefined };
  const cachePath = path.join(os.homedir(), '.grepr', 'auth', 'test-org.json');

  function tokenWithRefresh(refreshToken = 'refresh-token') {
    return { ...validToken('oauth-token'), refresh_token: refreshToken };
  }

  function mockRevokeAnswers() {
    mockAxiosPost.mockResolvedValueOnce({ data: {} });
  }

  function expectRevoked(refreshToken: string) {
    expect(mockAxiosPost).toHaveBeenCalledWith(
      'https://auth.grepr.ai/oauth/revoke',
      { client_id: 'test-client-id', token: refreshToken },
      expect.objectContaining({ headers: { 'Content-Type': 'application/json' } }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('test_login_noCachedToken_shouldRunBrowserFlowAndWriteCacheWithoutRevoking', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    const newToken = tokenWithRefresh();
    const pkce = vi.spyOn(auth, 'authenticateWithPKCE').mockResolvedValueOnce(newToken);
    mockDiskTokenMissing();
    mockDiskWriteSuccess();

    await auth.login();

    expect(pkce).toHaveBeenCalledTimes(1);
    expect(mockWriteJson).toHaveBeenCalledWith(cachePath, newToken, { spaces: 2, mode: 0o600 });
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('test_login_replacesCachedRefreshToken_shouldRevokeTheReplacedOneAfterWriting', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    const newToken = tokenWithRefresh('new-refresh');
    vi.spyOn(auth, 'authenticateWithPKCE').mockResolvedValueOnce(newToken);
    mockDiskTokenFound(tokenWithRefresh('old-refresh'));
    mockDiskWriteSuccess();
    mockRevokeAnswers();

    await auth.login();

    expect(mockWriteJson).toHaveBeenCalledWith(cachePath, newToken, { spaces: 2, mode: 0o600 });
    expectRevoked('old-refresh');
    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    expect(mockWriteJson.mock.invocationCallOrder[0]).toBeLessThan(mockAxiosPost.mock.invocationCallOrder[0]);
  });

  it('test_login_cachedTokenHasSameRefreshToken_shouldNotRevokeIt', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    vi.spyOn(auth, 'authenticateWithPKCE').mockResolvedValueOnce(tokenWithRefresh('same-refresh'));
    mockDiskTokenFound(tokenWithRefresh('same-refresh'));
    mockDiskWriteSuccess();

    await auth.login();

    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('test_login_browserFlowFails_shouldThrowWithoutTouchingCache', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    vi.spyOn(auth, 'authenticateWithPKCE').mockRejectedValueOnce(new Error('OAuth error: access_denied'));

    await expect(auth.login()).rejects.toThrow('access_denied');
    expect(mockWriteJson).not.toHaveBeenCalled();
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('test_login_diskWriteError_shouldThrowWithoutRevokingTheCachedToken', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    vi.spyOn(auth, 'authenticateWithPKCE').mockResolvedValueOnce(tokenWithRefresh('new-refresh'));
    mockDiskTokenFound(tokenWithRefresh('old-refresh'));
    mockEnsureDir.mockResolvedValueOnce(undefined);
    mockWriteJson.mockRejectedValueOnce(new Error('EACCES'));

    await expect(auth.login()).rejects.toThrow('EACCES');
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('test_logout_withRefreshToken_shouldRemoveCacheBeforeRevoking', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    mockDiskTokenFound(tokenWithRefresh());
    mockPathExists.mockResolvedValueOnce(true);
    mockRemove.mockResolvedValueOnce(undefined);
    mockRevokeAnswers();

    expect(await auth.logout()).toBe(true);
    expect(mockRemove).toHaveBeenCalledWith(cachePath);
    expectRevoked('refresh-token');
    expect(mockRemove.mock.invocationCallOrder[0]).toBeLessThan(mockAxiosPost.mock.invocationCallOrder[0]);
  });

  it('test_logout_revokeFails_shouldWarnAndReturnTrue', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockDiskTokenFound(tokenWithRefresh());
    mockPathExists.mockResolvedValueOnce(true);
    mockRemove.mockResolvedValueOnce(undefined);
    mockAxiosPost.mockRejectedValueOnce(new Error('network down'));

    expect(await auth.logout()).toBe(true);
    expect(warn).toHaveBeenCalledWith('Failed to revoke the refresh token:', 'network down');
    expect(mockRemove).toHaveBeenCalledWith(cachePath);
  });

  it('test_logout_revokeNeverAnswers_shouldGiveUpWithinTheBound', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockDiskTokenFound(tokenWithRefresh());
    mockPathExists.mockResolvedValueOnce(true);
    mockRemove.mockResolvedValueOnce(undefined);
    mockAxiosPost.mockImplementationOnce((_url: string, _body: object, options: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('canceled')), { once: true });
      }));
    const started = Date.now();

    expect(await auth.logout()).toBe(true);

    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(1900);
    expect(waited).toBeLessThan(4000);
    expect(warn).toHaveBeenCalledWith('Failed to revoke the refresh token:', 'no answer within 2000 ms');
  }, 10_000);

  it('test_logout_tokenWithoutRefreshToken_shouldRemoveCacheWithoutRevoking', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    mockDiskTokenFound(validToken());
    mockPathExists.mockResolvedValueOnce(true);
    mockRemove.mockResolvedValueOnce(undefined);

    expect(await auth.logout()).toBe(true);
    expect(mockAxiosPost).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith(cachePath);
  });

  it('test_logout_noCacheFile_shouldReturnFalseWithoutRevokingOrRemoving', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    mockDiskTokenMissing();
    mockDiskTokenMissing();

    expect(await auth.logout()).toBe(false);
    expect(mockAxiosPost).not.toHaveBeenCalled();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('test_refreshToken_responseWithoutRefreshToken_shouldKeepTheOneSent', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    mockAuth0Success('refreshed-access');

    const refreshed = await auth.refreshToken('kept-refresh');

    expect(refreshed.access_token).toBe('refreshed-access');
    expect(refreshed.refresh_token).toBe('kept-refresh');
  });

  it('test_refreshToken_responseWithRotatedRefreshToken_shouldUseTheNewOne', async () => {
    const auth = new GreprAuth(OAUTH_CONFIG);
    mockAxiosPost.mockResolvedValueOnce({
      data: { access_token: 'refreshed-access', refresh_token: 'rotated-refresh', token_type: 'Bearer', expires_in: 86400 },
    });

    const refreshed = await auth.refreshToken('old-refresh');

    expect(refreshed.refresh_token).toBe('rotated-refresh');
  });
});

describe('respondAndClose', () => {
  // Under Node, server.close() waits for a browser's open connections, so the sign-in command kept running
  // after the page was sent; respondAndClose closes them (checked under Node on macOS and Linux). Bun's
  // server.close() never waits, and on Linux bun leaves a connection that sent no request open, so this
  // checks what holds everywhere: the response tells the browser to close its connection.
  it('test_respondAndClose_browserHoldsConnectionsOpen_shouldTellItToCloseAndCloseTheServer', async () => {
    const server = createServer((_req, res) => respondAndClose(server, res, 200, '<p>signed in</p>'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected a TCP address');
    }
    // A browser opens a spare connection that sends nothing, and keeps the request's one alive.
    const spare = connect(address.port, '127.0.0.1');
    await once(spare, 'connect');
    const agent = new Agent({ keepAlive: true });
    const serverClosed = once(server, 'close');

    const response = await new Promise<{ connection?: string; body: string }>((resolve, reject) => {
      get({ host: '127.0.0.1', port: address.port, agent }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ connection: res.headers.connection, body }));
      }).on('error', reject);
    });
    await serverClosed;

    expect(response).toEqual({ connection: 'close', body: '<p>signed in</p>' });
    agent.destroy();
    spare.destroy();
  });
});

describe('NoAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('test_getAuthHeaders_shouldReturnEmptyHeadersWithNoTokenFetchOrCacheIO', async () => {
    const auth = new NoAuth({ ...BASE_CONFIG, authMethod: 'none', clientSecret: undefined });

    const headers = await auth.getAuthHeaders();

    expect(headers).toEqual({});
    expect(mockAxiosPost).not.toHaveBeenCalled();
    expect(mockPathExists).not.toHaveBeenCalled();
    expect(mockReadJson).not.toHaveBeenCalled();
    expect(mockEnsureDir).not.toHaveBeenCalled();
    expect(mockWriteJson).not.toHaveBeenCalled();
  });
});
