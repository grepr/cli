import { AuthConfig, ClientCredentialsAuth, GreprAuth, NoAuth } from './auth.js';

export type Auth = ClientCredentialsAuth | GreprAuth | NoAuth;

/**
 * The authenticator for the configured auth method. It lives apart from auth.ts so that tests
 * which replace auth.ts's classes still run this choice.
 */
export function createAuth(config: AuthConfig): Auth {
  switch (config.authMethod) {
    case 'client-credentials':
      return new ClientCredentialsAuth(config);
    case 'none':
      return new NoAuth(config);
    case 'oauth':
      return new GreprAuth(config);
  }
}
