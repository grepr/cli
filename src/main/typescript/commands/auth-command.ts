import { Command } from 'commander';
import { ICommand } from '../lib/command-registry.js';
import { createAuth, Auth } from '../lib/auth-factory.js';
import { CliOptions, MergeConfiguration } from '../types.js';

/**
 * `grepr login` and `grepr logout`. Every other command signs in on its first API call and
 * caches the token under ~/.grepr/auth; these do that step on its own, so a user can sign in
 * ahead of time or remove the cached session. Logout leaves the Auth0 session in the browser,
 * so a login right after it can sign in as the same account without asking.
 */
export class AuthCommand implements ICommand {

  addToProgram(program: Command, mergeConfiguration: MergeConfiguration): void {
    program
      .command('login')
      .description('Sign in to the organization and cache the token under ~/.grepr/auth '
        + '(OAuth opens a browser even when a cached token is still valid; '
        + 'client credentials are checked against Auth0)')
      .action(async (_options: object, command: Command) => {
        await this.run(command, mergeConfiguration, 'login', (options) => this.login(options));
      });

    program
      .command('logout')
      .description('Remove the organization\'s cached token from ~/.grepr/auth '
        + '(OAuth also revokes its refresh token)')
      .action(async (_options: object, command: Command) => {
        await this.run(command, mergeConfiguration, 'logout', (options) => this.logout(options));
      });
  }

  async login(options: CliOptions): Promise<void> {
    if (options.authMethod === 'none') {
      console.log('Authentication method is none: there is nothing to log in to.');
      return;
    }
    if (!options.authCache) {
      throw new Error('the auth cache is off (--no-auth-cache, or a saved configuration that sets it), '
        + 'so later commands would not use this login and would sign in again. '
        + 'Log in with a configuration that has the auth cache on.');
    }
    await this.createAuth(options).login();
    console.log(`Logged in to organization '${options.orgName}'${this.identity(options)}.`);
  }

  async logout(options: CliOptions): Promise<void> {
    if (options.authMethod === 'none') {
      console.log('Authentication method is none: there is nothing to log out of.');
      return;
    }
    const hadSession = await this.createAuth(options).logout();
    console.log(hadSession
      ? `Logged out of organization '${options.orgName}'${this.identity(options)}.`
      : `Not logged in to organization '${options.orgName}'${this.identity(options)}.`);
  }

  private createAuth(options: CliOptions): Auth {
    return createAuth({
      orgName: options.orgName,
      authBaseUrl: options.authBaseUrl,
      authMethod: options.authMethod,
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      authCache: options.authCache,
      browser: options.browser,
      debug: options.debug ?? false,
    });
  }

  /** Client-credentials tokens are cached per client, so the message names it. */
  private identity(options: CliOptions): string {
    return options.authMethod === 'client-credentials' ? ` as client '${options.clientId}'` : '';
  }

  private async run(
    command: Command,
    mergeConfiguration: MergeConfiguration,
    action: string,
    body: (options: CliOptions) => Promise<void>
  ): Promise<void> {
    try {
      const globalOptions = command.parent?.opts() || {};
      await body(await mergeConfiguration(globalOptions));
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.error(`Error during ${action}:`, errorMessage);
      process.exit(1);
    }
  }
}
