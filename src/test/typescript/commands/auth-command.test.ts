import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import { Command } from 'commander';
import type { AuthConfig } from '../../../main/typescript/lib/auth.js';
import type { CliOptions } from '../../../main/typescript/types.js';

const mockLogin = vi.fn();
const mockLogout = vi.fn();
const constructedWith: { kind: string; config: AuthConfig }[] = [];

function mockAuthClass(kind: string) {
  return class {
    constructor(config: AuthConfig) {
      constructedWith.push({ kind, config });
    }
    login = mockLogin;
    logout = mockLogout;
  };
}

vi.mock('../../../main/typescript/lib/auth.js', () => ({
  GreprAuth: mockAuthClass('oauth'),
  ClientCredentialsAuth: mockAuthClass('client-credentials'),
  NoAuth: mockAuthClass('none'),
}));

const { AuthCommand } = await import('../../../main/typescript/commands/auth-command.js');

const OAUTH_OPTIONS: CliOptions = {
  orgName: 'acme',
  authBaseUrl: 'https://auth.grepr.ai',
  authMethod: 'oauth',
  clientId: 'web-client',
  authCache: true,
  browser: true,
};

describe('AuthCommand', () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    constructedWith.length = 0;
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
  });

  it('test_login_oauth_shouldLogInAndReportOrg', async () => {
    mockLogin.mockResolvedValueOnce(undefined);

    await new AuthCommand().login(OAUTH_OPTIONS);

    expect(constructedWith).toHaveLength(1);
    expect(constructedWith[0].kind).toBe('oauth');
    expect(constructedWith[0].config).toEqual({
      orgName: 'acme', authBaseUrl: 'https://auth.grepr.ai', authMethod: 'oauth', clientId: 'web-client',
      clientSecret: undefined, authCache: true, browser: true, debug: false });
    expect(mockLogin).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("Logged in to organization 'acme'.");
  });

  it('test_login_clientCredentials_shouldNameTheClient', async () => {
    mockLogin.mockResolvedValueOnce(undefined);

    await new AuthCommand().login({
      ...OAUTH_OPTIONS, authMethod: 'client-credentials', clientId: 'svc', clientSecret: 'secret' });

    expect(constructedWith[0].kind).toBe('client-credentials');
    expect(log).toHaveBeenCalledWith("Logged in to organization 'acme' as client 'svc'.");
  });

  it('test_login_authCacheOff_shouldRefuseBeforeSigningIn', async () => {
    await expect(new AuthCommand().login({ ...OAUTH_OPTIONS, authCache: false }))
      .rejects.toThrow('the auth cache is off');

    expect(constructedWith).toHaveLength(0);
    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('test_login_noneMethod_shouldNotCreateAnAuthenticator', async () => {
    await new AuthCommand().login({ ...OAUTH_OPTIONS, authMethod: 'none' });

    expect(constructedWith).toHaveLength(0);
    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('test_logout_hadSession_shouldReportLoggedOut', async () => {
    mockLogout.mockResolvedValueOnce(true);

    await new AuthCommand().logout(OAUTH_OPTIONS);

    expect(log).toHaveBeenCalledWith("Logged out of organization 'acme'.");
  });

  it('test_logout_authCacheOff_shouldStillRemoveTheSession', async () => {
    mockLogout.mockResolvedValueOnce(true);

    await new AuthCommand().logout({ ...OAUTH_OPTIONS, authCache: false });

    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("Logged out of organization 'acme'.");
  });

  it('test_logout_noSession_shouldReportNotLoggedIn', async () => {
    mockLogout.mockResolvedValueOnce(false);

    await new AuthCommand().logout(OAUTH_OPTIONS);

    expect(log).toHaveBeenCalledWith("Not logged in to organization 'acme'.");
  });

  it('test_logout_noneMethod_shouldNotCreateAnAuthenticator', async () => {
    await new AuthCommand().logout({ ...OAUTH_OPTIONS, authMethod: 'none' });

    expect(constructedWith).toHaveLength(0);
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it('test_addToProgram_shouldRegisterLoginAndLogout', () => {
    const program = new Command();

    new AuthCommand().addToProgram(program, vi.fn());

    expect(program.commands.map(command => command.name())).toEqual(['login', 'logout']);
  });
});
