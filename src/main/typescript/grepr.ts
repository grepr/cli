#!/usr/bin/env node

import { Command } from 'commander';
import process from 'process';
import { readFileSync, realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { ConfigManager } from './lib/config.js';
import { CommandRegistry } from './lib/command-registry.js';
import { QueryCommand } from './commands/query-command.js';
import { SqlCommand } from './commands/sql-command.js';
import { ConfigCommand } from './commands/config-command.js';
import { AuthCommand } from './commands/auth-command.js';
import { JobListCommand, JobCrudCommand } from './commands/job-command.js';
import { JobPlanCommand } from './commands/job-plan-command.js';
import { JobDraftCommand } from './commands/job-draft-command.js';
import { JobApplyCommand } from './commands/job-apply-command.js';
import { IntegrationListCommand, IntegrationCrudCommand } from './commands/integration-command.js';
import { DatasetListCommand, DatasetCrudCommand } from './commands/dataset-command.js';
import { GrokParseCommand } from './commands/grok-command.js';
import { DocsSearchCommand } from './commands/docs-command.js';
import { DocsGetCommand } from './commands/docs-get-command.js';
import { SqlValidateCommand } from './commands/sql-validate-command.js';
import { BackfillCommand } from './commands/backfill-command.js';
import { AgentCommand } from './commands/agent-command.js';
import { InvestigationCommand } from './commands/investigation-command.js';
import { InvestigationMemoryCommand } from './commands/investigation-memory-command.js';
import { ApiCommand } from './commands/api-command.js';
import { TemporaryExceptionCommand } from './commands/temporary-exception-command.js';
import { MetricsRuleCommand } from './commands/metrics-rule-command.js';
import type { CliOptions } from './types.js';
import { parseAuthMethod, parseEnvUrl, parseQueryEngine, parseUrl } from './lib/option-parsers.js';

/**
 * Type predicate that narrows a Partial<CliOptions> to a fully-resolved CliOptions.
 * Returns true when every required field has been populated (either by user input,
 * saved config, env vars, or default values).
 */
function isResolvedCliOptions(options: Partial<CliOptions>): options is CliOptions {
  return (
    typeof options.orgName === 'string' &&
    typeof options.authBaseUrl === 'string' &&
    typeof options.clientId === 'string' &&
    (options.authMethod === 'oauth' || options.authMethod === 'client-credentials' || options.authMethod === 'none')
  );
}

/**
 * Get the version from package.json
 */
function getVersion(): string {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);

    // Look in the same folder first. A binary distribution must read its own package.json, not one in a parent folder.
    const possiblePaths = [
      join(__dirname, 'package.json'),       // Binary distribution: grepr.js in same dir as package.json
      join(__dirname, '../../../package.json'), // Development: src/main/typescript/grepr.ts -> package.json
      join(__dirname, '../../package.json'), // Build output and npm install: build/dist/grepr.js -> package.json
      join(__dirname, '../package.json'),    // Alternative distribution structure
    ];

    for (const packageJsonPath of possiblePaths) {
      try {
        const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
        return packageJson.version;
      } catch {
        // Continue to next path
      }
    }

    throw new Error('package.json not found in any expected location');
  } catch (error) {
    console.warn('Could not read version from package.json:', error);
    return '1.1.0'; // fallback version
  }
}

/**
 * Main CLI application for Grepr query tool using self-registering commands
 */
export class GreprQueryCLI {
  private program: Command;
  private commandRegistry: CommandRegistry;

  constructor() {
    this.program = new Command();
    this.commandRegistry = new CommandRegistry();
  }

  /**
   * Merge configuration with CLI options.
   * Priority order: CLI args > env vars > saved config > defaults
   */
  async mergeConfiguration(options: Partial<CliOptions>): Promise<CliOptions> {
    const configManager = new ConfigManager();
    // Snapshot CLI args before the saved-config merge so the env-var fallbacks
    // below can override saved config but still yield to explicit CLI args.
    const cliOptions = { ...options };
    const defaultedOptions = new Set(
      Object.keys(options).filter(optionName => this.program.getOptionValueSource(optionName) === 'default')
    );

    if (options.conf) {
      try {
        const savedConfig = await configManager.getConfig(options.conf);
        if (savedConfig) {
          options = ConfigManager.mergeConfigWithOptions(savedConfig, options, defaultedOptions);
          delete options.conf;
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        console.error(`Error loading configuration '${options.conf}': ${errorMessage}`);
        process.exit(1);
      }
    } else if (!options.orgName) {
      try {
        const defaultConfig = await configManager.getDefaultConfig();
        if (defaultConfig) {
          const defaultName = await configManager.getDefaultConfigName();
          if (!options.quiet) {
            console.error(`Using default configuration: ${defaultName || 'unknown'}`);
          }
          options = ConfigManager.mergeConfigWithOptions(defaultConfig, options, defaultedOptions);
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        console.warn(`Warning: Could not load default configuration: ${errorMessage}`);
      }
    }

    // Apply environment variable fallbacks. These are overridden by explicit
    // CLI args but take priority over saved config.
    if (!cliOptions.orgName && process.env.GREPR_ORG_NAME) {
      options.orgName = process.env.GREPR_ORG_NAME;
    }
    if (!cliOptions.apiBaseUrl && process.env.GREPR_API_BASE_URL) {
      options.apiBaseUrl = parseEnvUrl('GREPR_API_BASE_URL', process.env.GREPR_API_BASE_URL);
    }
    if (!cliOptions.clientId && process.env.GREPR_CLIENT_ID) {
      options.clientId = process.env.GREPR_CLIENT_ID;
    }
    if (!cliOptions.clientSecret && process.env.GREPR_CLIENT_SECRET) {
      options.clientSecret = process.env.GREPR_CLIENT_SECRET;
    }
    if (!cliOptions.authBaseUrl && process.env.GREPR_AUTH_BASE_URL) {
      options.authBaseUrl = parseEnvUrl('GREPR_AUTH_BASE_URL', process.env.GREPR_AUTH_BASE_URL);
    }
    // Unlike the fallbacks above, the auth method is always validated, since
    // it can also arrive via CLI arg or saved config.
    const authMethodInput =
      !cliOptions.authMethod && process.env.GREPR_AUTH_METHOD
        ? process.env.GREPR_AUTH_METHOD
        : options.authMethod;
    options.authMethod = parseAuthMethod(authMethodInput);

    // Query engine resolves from GREPR_QUERY_ENGINE only (no flag/saved config)
    // and is validated here. Left undefined when unset; the query command defaults.
    options.queryEngine = parseQueryEngine(process.env.GREPR_QUERY_ENGINE);

    if (!options.orgName) {
      console.error('Error: --org-name is required (unless using --conf with a saved configuration or a default configuration is set)');
      process.exit(1);
    }

    // Set all the defaults
    if (!options.authBaseUrl) {
      // Auth0 custom domain. Must match the domain used when generating the
      // Self-Service Enterprise Connection ticket in Auth0 — when Auth0
      // federates to the customer's IdP it uses {authBaseUrl}/login/callback,
      // and the customer's IdP only has that exact URL registered.
      options.authBaseUrl = 'https://auth.grepr.ai';
    }

    if (!options.apiBaseUrl) {
      options.apiBaseUrl = `https://${options.orgName}.app.grepr.ai/api`;
    }

    if (!options.clientId) {
      // prod app clientId.
      options.clientId = '4XOD92WjzdfT4yxWeHpwh4J2u8t9qPtS';
    }

    if (!options.authMethod) {
      options.authMethod = options.clientSecret ? 'client-credentials' : 'oauth';
    }

    if (!isResolvedCliOptions(options)) {
      throw new Error('Internal error: required CLI options missing after default resolution');
    }
    return options;
  }

  /**
   * Register all commands with the command registry
   */
  private registerCommands(): void {
    this.commandRegistry.register(new AgentCommand());
    this.commandRegistry.register(new InvestigationCommand());
    this.commandRegistry.register(new InvestigationMemoryCommand());
    // Register streaming commands
    this.commandRegistry.register(new QueryCommand());
    this.commandRegistry.register(new SqlCommand());

    // Register public write workflow commands
    this.commandRegistry.register(new BackfillCommand());

    // Register session and configuration commands
    this.commandRegistry.register(new AuthCommand());
    this.commandRegistry.register(new ConfigCommand());

    // Register job commands
    this.commandRegistry.register(new JobListCommand());
    this.commandRegistry.register(new JobCrudCommand());

    // Register pipeline-editing commands (terraform-style plan / draft / apply)
    this.commandRegistry.register(new JobPlanCommand());
    this.commandRegistry.register(new JobDraftCommand());
    this.commandRegistry.register(new JobApplyCommand());

    // Register temporary exception commands
    this.commandRegistry.register(new TemporaryExceptionCommand());

    // Register integration commands
    this.commandRegistry.register(new IntegrationListCommand());
    this.commandRegistry.register(new IntegrationCrudCommand());

    // Register dataset commands
    this.commandRegistry.register(new DatasetListCommand());
    this.commandRegistry.register(new DatasetCrudCommand());

    // Register SQL commands
    this.commandRegistry.register(new SqlValidateCommand());

    // Register grok commands
    this.commandRegistry.register(new GrokParseCommand());

    // Register docs commands
    this.commandRegistry.register(new DocsSearchCommand());
    this.commandRegistry.register(new DocsGetCommand());

    // Register metrics pipeline anomaly rule, anomaly and notification target commands
    this.commandRegistry.register(new MetricsRuleCommand());

    // Register the generic API command, for endpoints without a dedicated command
    this.commandRegistry.register(new ApiCommand());
  }

  /**
   * Setup CLI commands and options
   */
  setupCLI(): Command {
    this.program
      .name('grepr')
      .description('Grepr Command Line Interface (CLI) Tool')
      .version(getVersion());

    // Global options for all commands
    this.program
      .option('--conf <name>', 'Use saved configuration from ~/.grepr/cli-config.json')
      .option('--org-name <name>', 'Organization name (required unless using --conf)')
      .option('--api-base-url <url>', 'API server base URL (default: https://<orgName>.app.grepr.ai/api)', parseUrl)
      .option('--auth-base-url <url>', 'Auth0 base URL', parseUrl)
      .option('--auth-method <method>', 'Authentication method (oauth, client-credentials, none)')
      .option('--client-id <id>', 'OAuth Client ID (optional, defaults to Web Client ID)')
      .option('--client-secret <secret>', 'Client secret for client-credentials authentication (required when using --auth-method client-credentials)')
      .option('--no-auth-cache', 'Force fresh authentication by ignoring cached tokens', true)
      .option('--no-browser', 'Do not automatically open browser for OAuth authentication', true)
      .option('--timezone <tz>', 'Timezone for timestamp formatting (e.g., UTC, America/New_York)', 'system')
      .option('-o, --output <file>', 'Output results to file instead of stdout; on a command with -f, a format name such as json selects that format unless -f is given')
      .option('-d, --debug', 'Enable debug output')
      .option('-q, --quiet', 'Suppress non-essential output')
      .hook('preAction', (program, actionCommand) => selectFormatFromOutput(program, actionCommand));

    // Register all commands using the registry. Registration resolves
    // GREPR_OUTPUT_FORMAT, which happens before commander owns the process and
    // so would otherwise surface a bad value as an uncaught stack trace.
    this.registerCommands();
    try {
      this.commandRegistry.registerAll(this.program, this.mergeConfiguration.bind(this));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`error: ${message}`);
      process.exit(1);
    }

    this.applyCommandAllowlist();

    return this.program;
  }

  /**
   * When GREPR_ALLOWED_SUBCOMMANDS is set (sandboxed/embedded use), expose ONLY the whitelisted
   * subcommands: any command whose name does not start with an allowed prefix is removed, so it is
   * absent from `--help` (commander routes and renders help off this same array), and a hidden
   * stand-in takes its place that says it isn't available. Unset => no filtering (normal CLI);
   * set-but-empty => no subcommands are exposed.
   */
  private applyCommandAllowlist(): void {
    const raw = process.env.GREPR_ALLOWED_SUBCOMMANDS;
    if (raw === undefined) {
      return;
    }
    const allowed = raw.split(/[\s,]+/).filter((prefix) => prefix.length > 0);
    // An entry ending in ':' is a namespace prefix and matches every command in it (e.g.
    // 'dataset:' -> 'dataset:list', 'dataset:create'); any other entry must match the command name
    // exactly. This matches the server's GREPR_ALLOWED_SUBCOMMANDS format (SandboxTool.greprSubcommands
    // emits 'dataset:' for a whole namespace vs 'job:get'/'query' for single commands) and, crucially,
    // does NOT fail open: an unanchored startsWith would let 'job' silently grant 'job:apply' etc.
    const isAllowed = (name: string): boolean =>
      allowed.some((prefix) =>
        prefix.endsWith(':') ? name.startsWith(prefix) : name === prefix);
    // commander types `commands` readonly (it has no public command-removal API), but it is the
    // very array commander routes and renders help from, so mutating it in place removes commands
    // from both. Editing in place keeps commander's own reference; a single readonly->mutable
    // assertion is unavoidable here.
    const commands = this.program.commands as Command[];
    const allowedCommands = commands.filter((command) => isAllowed(command.name()));
    const removedCommands = commands.filter((command) => !isAllowed(command.name()));
    commands.length = 0;
    commands.push(...allowedCommands);
    this.addUnavailableStandIns(removedCommands, allowedCommands.map((command) => command.name()));
  }

  /**
   * Registers a hidden stand-in under each removed command's name and aliases, so calling one says
   * it isn't available, rather than failing as an unknown command or, with nothing allowed, as an
   * unknown option of the root program (which sends an agent chasing its syntax). Hidden, the
   * stand-ins stay out of help. The message names no reason beyond availability: tools, skills and
   * the memory setting all shape the allowlist.
   */
  private addUnavailableStandIns(removed: Command[], available: string[]): void {
    const program = this.program;
    for (const command of removed) {
      const refuse = (): never =>
        program.error(
          `error: grepr ${command.name()} isn't available to this agent. ` +
            (available.length > 0
              ? `Available grepr commands: ${available.join(', ')}.`
              : 'No grepr commands are available to it.'),
          { exitCode: 1, code: 'grepr.commandUnavailable' }
        );
      // A fresh command, never the removed one, so nothing the real command does can run. It takes
      // any options and any extra arguments, so it refuses instead of commander.
      const standIn = new UnavailableCommand(command.name(), refuse)
        .aliases(command.aliases())
        .helpOption(false)
        .allowUnknownOption()
        .allowExcessArguments()
        .action(refuse);
      program.addCommand(standIn, { hidden: true });
    }
  }
}

/**
 * Agents often write `-o json` to ask for JSON. When the `-o` value is a format that the
 * command accepts and `-f` is absent, use it as the format and write to stdout, not to a file.
 */
function selectFormatFromOutput(program: Command, actionCommand: Command): void {
  const output: unknown = program.getOptionValue('output');
  const formatOption = actionCommand.options.find(option => option.attributeName() === 'format');
  if (typeof output !== 'string' || !formatOption?.parseArg
      || actionCommand.getOptionValueSource('format') === 'cli') {
    return;
  }
  let format: unknown;
  try {
    format = formatOption.parseArg<unknown>(output, undefined);
  } catch {
    return;
  }
  actionCommand.setOptionValueWithSource('format', format, 'cli');
  program.setOptionValue('output', undefined);
}

/** A command the allowlist removed: running it, or asking for its help, refuses instead. */
class UnavailableCommand extends Command {
  constructor(name: string, private readonly refuse: () => never) {
    super(name);
  }

  // commander's `help <command>` calls the command's help() directly, past its options and action.
  override help(): never {
    return this.refuse();
  }
}

function isMainModule(): boolean {
  const entryPoint = process.argv[1];
  return entryPoint !== undefined
    && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entryPoint);
}

if (isMainModule()) {
  const cli = new GreprQueryCLI();
  cli.setupCLI().parse();
}
