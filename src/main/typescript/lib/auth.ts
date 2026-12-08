import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import { randomBytes, createHash } from 'crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { URL } from 'url';
import open from 'open';
import axios from 'axios';
import { ApiClientConfig } from '../types.js';

const AUTH_CACHE_DIR = path.join(os.homedir(), '.grepr', 'auth');

/** Writes a token cache file readable only by the user. Errors propagate. */
async function writeTokenFile(filePath: string, tokenData: TokenData): Promise<void> {
  await fs.ensureDir(AUTH_CACHE_DIR, { mode: 0o700 });
  await fs.writeJson(filePath, tokenData, { spaces: 2, mode: 0o600 });
}

/** Deletes a token cache file. Returns false when there was none. */
async function removeTokenFile(filePath: string): Promise<boolean> {
  if (!(await fs.pathExists(filePath))) {
    return false;
  }
  await fs.remove(filePath);
  return true;
}

/** What authentication reads from the client configuration: everything but the API's URL. */
export type AuthConfig = Omit<ApiClientConfig, 'apiBaseUrl'>;

/**
 * Auth0 answers a revoke in about 150 ms. A stalled one must not hold up a command for long;
 * the same bound as the web app's logout.
 */
const REVOKE_WAIT_MS = 2_000;

/**
 * Revokes a refresh token at Auth0, giving up after REVOKE_WAIT_MS. A failure only warns:
 * the cached copy is already gone, and the token then lapses on its own.
 */
async function revokeRefreshToken(config: AuthConfig, refreshToken: string, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(REVOKE_WAIT_MS);
  try {
    await axios.post(`${config.authBaseUrl}/oauth/revoke`, {
      client_id: config.clientId,
      token: refreshToken,
    }, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    signal?.throwIfAborted();
    const errorMessage = timeout.aborted
      ? `no answer within ${REVOKE_WAIT_MS} ms`
      : error instanceof Error ? error.message : 'Unknown error';
    console.warn('Failed to revoke the refresh token:', errorMessage);
  }
}

/**
 * Answers the sign-in callback and closes the server, then every connection still open to it
 * once the response is done, whether it was sent or cut off. A browser keeps its connection
 * alive and may hold a spare one, and server.close() alone waits for them, which kept the
 * command running after the sign-in.
 */
export function respondAndClose(server: Server, res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html', 'Connection': 'close' });
  res.once('close', () => server.closeAllConnections());
  res.end(html);
  server.close();
}

interface TokenData {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  expires_at: number;
  token_type: string;
}

interface ClientCredentialsConfig extends AuthConfig {
  clientSecret: string;
  authMethod: 'client-credentials';
}

interface OAuthAuthConfig extends AuthConfig {
  authMethod: 'oauth';
  authUrl: string;
  tokenUrl: string;
  redirectUrl: string;
  audience: string;
  clientId: string;
  orgId: string;
}

/**
 * Client credentials (2-legged) authentication for non-interactive use.
 * Exchanges client_id + client_secret for a Bearer token via Auth0's /oauth/token endpoint.
 *
 * Token resolution order (in priority):
 * 1. In-memory cache  (always checked first, no I/O)
 * 2. Disk cache       (if authCache === true and cache file exists and token not expired)
 * 3. Auth0 fetch      (last resort — saves result to in-memory and disk)
 */
export class ClientCredentialsAuth {
  public config: ClientCredentialsConfig;
  private cachedToken: TokenData | null = null;

  constructor(options: AuthConfig) {
    this.config = this.buildConfig(options);
  }

  /**
   * Get the path to the M2M token cache file for this client ID.
   */
  private get tokenCachePath(): string {
    return path.join(AUTH_CACHE_DIR, `${this.config.clientId}-m2m.json`);
  }

  /**
   * Build configuration from command-line options
   */
  private buildConfig(options: AuthConfig): ClientCredentialsConfig {
    const { clientSecret } = options;

    if (!clientSecret) {
      throw new Error('Client secret is required for client-credentials authentication. Use --client-secret option.');
    }

    return {
      ...options,
      clientSecret,
      authMethod: 'client-credentials' as const,
    };
  }

  /**
   * Get authentication headers for API requests
   */
  async getAuthHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
    signal?.throwIfAborted();
    const token = await this.getAccessToken(signal);
    return {
      'Authorization': `Bearer ${token}`
    };
  }

  /**
   * Load cached M2M token from disk. Returns null on cache miss or read error.
   */
  private async loadCachedToken(): Promise<TokenData | null> {
    try {
      if (await fs.pathExists(this.tokenCachePath)) {
        return await fs.readJson(this.tokenCachePath);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.warn('Failed to load cached M2M token:', errorMessage);
    }
    return null;
  }

  /**
   * Save M2M token to disk cache with restricted permissions (0600).
   * Errors are swallowed with a warning so a write failure never blocks a CLI invocation.
   */
  private async saveCachedToken(tokenData: TokenData): Promise<void> {
    try {
      await writeTokenFile(this.tokenCachePath, tokenData);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.warn('Failed to save M2M token to cache:', errorMessage);
    }
  }

  /**
   * Get a valid access token, fetching a new one if expired.
   * Checks in-memory cache first, then disk cache (if authCache is enabled), then Auth0.
   */
  private async getAccessToken(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.cachedToken && !this.isTokenExpired(this.cachedToken)) {
      return this.cachedToken.access_token;
    }

    if (this.config.authCache) {
      const diskToken = await this.loadCachedToken();
      if (diskToken && !this.isTokenExpired(diskToken)) {
        this.cachedToken = diskToken;
        return diskToken.access_token;
      }
    }

    const tokenData = await this.fetchToken(signal);
    this.cachedToken = tokenData;
    if (this.config.authCache) {
      await this.saveCachedToken(tokenData);
    }
    return tokenData.access_token;
  }

  /**
   * Fetches a fresh token and caches it on disk, whatever the cache setting, so later
   * commands reuse it. Fails when Auth0 rejects the credentials or the cache can't be written.
   */
  async login(signal?: AbortSignal): Promise<void> {
    const tokenData = await this.fetchToken(signal);
    this.cachedToken = tokenData;
    await writeTokenFile(this.tokenCachePath, tokenData);
  }

  /** Deletes the cached token. Returns false when there was none. */
  async logout(): Promise<boolean> {
    this.cachedToken = null;
    return removeTokenFile(this.tokenCachePath);
  }

  /** Exchanges the client id and secret for a token at Auth0. */
  private async fetchToken(signal?: AbortSignal): Promise<TokenData> {
    signal?.throwIfAborted();
    const tokenUrl = `${this.config.authBaseUrl}/oauth/token`;
    const tokenParams = {
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      audience: 'service',
      grant_type: 'client_credentials',
    };

    try {
      const response = await axios.post(tokenUrl, tokenParams, {
        signal,
        headers: {
          'Content-Type': 'application/json'
        }
      });

      const tokenData: TokenData = response.data;
      tokenData.expires_at = Date.now() + (tokenData.expires_in * 1000);
      return tokenData;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const response =
        (error as { response?: { status?: number; data?: { error?: string; error_description?: string } } })?.response;
      const detail = response?.data?.error_description || response?.data?.error || errorMessage;
      const status = response?.status ? ` (HTTP ${response.status})` : '';
      throw new Error(`Client credentials token exchange failed${status} at ${tokenUrl}: ${detail}`);
    }
  }

  /**
   * Check if token is expired (with 5 minute buffer)
   */
  private isTokenExpired(tokenData: TokenData): boolean {
    if (!tokenData.expires_at) {
      return true;
    }
    const buffer = 5 * 60 * 1000;
    return Date.now() >= (tokenData.expires_at - buffer);
  }
}

/** Pass-through auth: attaches no headers (used when auth is injected downstream). */
export class NoAuth {
  public config: AuthConfig;

  constructor(options: AuthConfig) {
    this.config = options;
  }

  async getAuthHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
    signal?.throwIfAborted();
    return {};
  }

  /** There is no session to sign in to. */
  login(): Promise<void> {
    return Promise.resolve();
  }

  /** There is no session, so nothing to remove. */
  logout(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

/**
 * OAuth-based authentication (simplified version for now)
 */
export class GreprAuth {
  public config: OAuthAuthConfig;

  constructor(options: AuthConfig) {
    this.config = this.buildConfig(options);
  }

  /**
   * Get the path to the token cache file
   */
  private get tokenCachePath(): string {
    return path.join(AUTH_CACHE_DIR, `${this.config.orgId}.json`);
  }

  /**
   * Build configuration from command-line options
   */
  private buildConfig(options: AuthConfig): OAuthAuthConfig {
    const {
      orgName,
      authBaseUrl,
    } = options;

    if (!orgName) {
      throw new Error('Organization name is required. Use --org-name option.');
    }

    const orgId = orgName.toLowerCase().replace(/[^a-z0-9]/g, '-');

    const oauthConf = {
      ...options,
      authMethod: 'oauth' as const,
      authUrl: `${authBaseUrl}/authorize`,
      tokenUrl: `${authBaseUrl}/oauth/token`,
      redirectUrl: `http://${orgId}.app.localhost:3000`,
      audience: 'service',
      orgId
    };

    if (options.debug) {
      console.error('OAuth configuration:', { ...oauthConf, clientSecret: oauthConf.clientSecret ? '[REDACTED]' : undefined });
    }

    return oauthConf;
  }

  /**
   * Get authentication headers for API requests (OAuth uses Bearer token)
   */
  async getAuthHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
    signal?.throwIfAborted();
    const token = await this.getAccessToken(signal);
    return {
      'Authorization': `Bearer ${token}`
    };
  }

  /**
   * Get a valid access token, refreshing if necessary
   */
  async getAccessToken(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    // Skip cache if --no-auth-cache option is set
    if (!this.config.authCache) {
      console.error('Forcing fresh authentication (--no-auth-cache option enabled)');
      return await this.performFreshAuthentication(signal);
    }

    const cachedToken = await this.loadCachedToken();

    if (cachedToken && !this.isTokenExpired(cachedToken)) {
      return cachedToken.access_token;
    }

    if (cachedToken?.refresh_token && this.isTokenExpired(cachedToken)) {
      try {
        const refreshedToken = await this.refreshToken(cachedToken.refresh_token, signal);
        await this.saveCachedToken(refreshedToken);
        return refreshedToken.access_token;
      } catch {
        signal?.throwIfAborted();
        console.warn('Token refresh failed, starting new authentication flow');
      }
    }

    // Start new OAuth flow and cache the result
    return await this.performFreshAuthentication(signal);
  }

  /**
   * Perform fresh OAuth authentication and optionally cache the result
   */
  private async performFreshAuthentication(signal?: AbortSignal): Promise<string> {
    const newToken = await this.authenticateWithPKCE(signal);

    // Only save to cache if caching is enabled
    if (this.config.authCache) {
      await this.saveCachedToken(newToken);
    }

    return newToken.access_token;
  }

  /**
   * Signs in through the browser, even when a cached token is still valid, and caches the
   * new token whatever the cache setting, so later commands reuse it. The refresh token it
   * replaces is revoked, so a copy of the old cache file stops working.
   */
  async login(signal?: AbortSignal): Promise<void> {
    const newToken = await this.authenticateWithPKCE(signal);
    const replaced = await this.loadCachedToken();
    await writeTokenFile(this.tokenCachePath, newToken);
    if (replaced?.refresh_token && replaced.refresh_token !== newToken.refresh_token) {
      await revokeRefreshToken(this.config, replaced.refresh_token, signal);
    }
  }

  /**
   * Deletes the cached token, then revokes its refresh token at Auth0, so a copy of the cache
   * file can't mint new access tokens. The file goes first, so an interrupted or failed
   * revocation still leaves no token on disk; the access token expires on its own. Returns
   * false when there was no cached token.
   */
  async logout(signal?: AbortSignal): Promise<boolean> {
    const cachedToken = await this.loadCachedToken();
    const removed = await removeTokenFile(this.tokenCachePath);
    if (cachedToken?.refresh_token) {
      await revokeRefreshToken(this.config, cachedToken.refresh_token, signal);
    }
    return removed;
  }

  /**
   * OAuth 2.0 PKCE flow with local callback server
   */
  async authenticateWithPKCE(signal?: AbortSignal): Promise<TokenData> {
    signal?.throwIfAborted();
    const { codeVerifier, codeChallenge } = this.generatePKCEPair();
    const state = randomBytes(16).toString('hex');

    // Build authorization URL with custom parameters
    const authParams = {
      client_id: this.config.clientId,
      response_type: 'code',
      redirect_uri: this.config.redirectUrl,
      scope: 'profile email offline_access',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state: state,
      // Auth0 custom parameters
      audience: this.config.audience,
      organization: this.config.orgName,
    };

    const authUrl = `${this.config.authUrl}?${new URLSearchParams(authParams).toString()}`;

    console.error('Opening browser for authentication...');
    console.error(`If the browser doesn't open automatically, visit: ${authUrl}`);

    // Start local callback server
    const authCode = await this.startCallbackServer(state, authUrl, signal);
    console.error('Authorization code received, exchanging for access token...');

    // Exchange authorization code for access token
    const tokenResponse = await this.exchangeCodeForToken(authCode, codeVerifier, signal);
    console.error('Authentication successful!');

    return tokenResponse;
  }

  /**
   * Generate PKCE code verifier and challenge
   */
  generatePKCEPair(): { codeVerifier: string; codeChallenge: string } {
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    return { codeVerifier, codeChallenge };
  }

  /**
   * Start local HTTP server to receive OAuth callback
   */
  async startCallbackServer(expectedState: string, authUrl: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url || '', `http://${this.config.orgId}.app.localhost:3000`);

        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        const error = url.searchParams.get('error');

        if (error) {
          respondAndClose(server, res, 400, `<h1>Authentication Error</h1><p>${error}</p>`);
          reject(new Error(`OAuth error: ${error}`));
          return;
        }

        if (state !== expectedState) {
          respondAndClose(server, res, 400, '<h1>Authentication Error</h1><p>Invalid state parameter</p>');
          reject(new Error('Invalid state parameter'));
          return;
        }

        if (!code) {
          respondAndClose(server, res, 400, '<h1>Authentication Error</h1><p>No authorization code received</p>');
          reject(new Error('No authorization code received'));
          return;
        }

        respondAndClose(server, res, 200, '<h1>Authentication Successful</h1><p>You can close this window.</p>');
        resolve(code);
      });

      const abort = (): void => {
        server.closeAllConnections();
        server.close();
        reject(new Error('Authentication cancelled'));
      };
      const cleanup = (): void => signal?.removeEventListener('abort', abort);
      signal?.addEventListener('abort', abort, { once: true });
      server.once('close', cleanup);
      server.listen(3000, () => {
        console.error(`Callback server started on http://${this.config.orgId}.app.localhost:3000`);

        if (!this.config.browser) {
          console.error('Browser auto-launch disabled (--no-browser option enabled)');
        } else {
          open(authUrl).catch(err => {
            console.warn('Failed to open browser automatically:', err.message);
          });
        }
      });

      server.on('error', (err) => {
        cleanup();
        reject(new Error(`Callback server error: ${err.message}`));
      });
    });
  }

  /**
   * Exchange authorization code for access token
   */
  async exchangeCodeForToken(authCode: string, codeVerifier: string, signal?: AbortSignal): Promise<TokenData> {
    const tokenParams = {
      grant_type: 'authorization_code',
      client_id: this.config.clientId,
      code: authCode,
      redirect_uri: `http://${this.config.orgId}.app.localhost:3000`,
      code_verifier: codeVerifier
    };

    try {
      const response = await axios.post(this.config.tokenUrl, tokenParams, {
        signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      });

      const tokenData = response.data;
      tokenData.expires_at = Date.now() + (tokenData['expires_in'] * 1000);

      return tokenData;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const errorData = (error as { response?: { data?: { error_description?: string } } })?.response?.data;
      throw new Error(`Token exchange failed: ${errorData?.error_description || errorMessage}`);
    }
  }

  /**
   * Refresh access token using refresh token
   */
  async refreshToken(refreshToken: string, signal?: AbortSignal): Promise<TokenData> {
    const refreshParams = {
      grant_type: 'refresh_token',
      client_id: this.config.clientId,
      refresh_token: refreshToken
    };

    try {
      const response = await axios.post(this.config.tokenUrl, refreshParams, {
        signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      });

      const tokenData = response.data;
      tokenData.expires_at = Date.now() + (tokenData['expires_in'] * 1000);
      // Without rotation, Auth0 answers with no refresh token and the one sent stays valid. Keep
      // it, so the cache can refresh again at the next expiry and logout can revoke it.
      tokenData.refresh_token ??= refreshToken;

      return tokenData;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const errorData = (error as { response?: { data?: { error_description?: string } } })?.response?.data;
      throw new Error(`Token refresh failed: ${errorData?.error_description || errorMessage}`);
    }
  }

  /**
   * Load cached token from file system
   */
  async loadCachedToken(): Promise<TokenData | null> {
    try {
      if (await fs.pathExists(this.tokenCachePath)) {
        return await fs.readJson(this.tokenCachePath);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.warn('Failed to load cached token:', errorMessage);
    }
    return null;
  }

  /**
   * Save token to cache
   */
  async saveCachedToken(tokenData: TokenData): Promise<void> {
    try {
      await writeTokenFile(this.tokenCachePath, tokenData);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.warn('Failed to save token to cache:', errorMessage);
    }
  }

  /**
   * Check if token is expired (with 5 minute buffer)
   */
  isTokenExpired(tokenData: TokenData): boolean {
    if (!tokenData.expires_at) {
      return true;
    }

    const buffer = 5 * 60 * 1000; // 5 minutes
    return Date.now() >= (tokenData.expires_at - buffer);
  }
}
