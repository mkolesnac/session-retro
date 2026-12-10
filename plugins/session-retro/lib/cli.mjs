/**
 * The dispatcher behind bin/session-retro. `route` decides what an argv asks
 * for; `main` does it and returns the exit code.
 *
 * Every command is Claude's: the owner starts the plugin's skill, and the skill
 * calls these.
 *
 *   session-retro config show [--json] [--settings <file>]
 *                                       the effective settings, paths absolute, defaults marked
 *   session-retro setup [--print] [--json] [--instructions <path>] [--script-dir <dir>]... [--run-manifest <glob>]...
 *                                       detects the project's settings and writes session-retro.json
 *                                       (`session-retro setup --help` has the flags)
 *   session-retro docs path <name>      the absolute path of a plugin doc
 *   session-retro <tool> [args]         one row of lib/tools.mjs each
 *   session-retro <tool> --help         the tool's header comment
 *   session-retro help
 *
 * Exit codes: 0 done · 1 the command failed (an unknown command or doc, an invalid
 * settings file) · 2 used wrongly · 127 the tool is not in this copy of the plugin ·
 * otherwise the tool's own exit code.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';

import { configAsJson, describeConfig, loadConfig } from './config.mjs';
import { docPath } from './docs.mjs';
import { RetroError, UsageError } from './errors.mjs';
import { setupCommand } from './setup.mjs';
import { TOOLS } from './tools.mjs';

export const BUILTINS = ['config', 'docs', 'help', 'setup'];

export function usage(pluginRoot, tools = TOOLS) {
  const width = Math.max(10, ...tools.map((t) => t.name.length));
  return [
    'usage: session-retro <command> [args]',
    '',
    '  config show [--json] [--settings <file>]',
    '                       the effective settings: paths absolute, defaults marked',
    '  setup [--print] [--json] [--instructions <path>] [--script-dir <dir>]... [--run-manifest <glob>]...',
    '                       detect the project\'s settings and write session-retro.json (--help for the flags)',
    '  docs path <name>     the absolute path of a plugin doc (settings, instructions, cost-model, …)',
    '  help                 this text',
    '',
    ...(tools.length ? ['tools:', ...tools.map((t) => `  ${t.name.padEnd(width)}  ${t.summary}`), ''] : []),
    `plugin root: ${pluginRoot}`,
  ].join('\n');
}

/**
 * What `argv` asks for: { kind: 'help' | 'builtin' | 'tool' | 'toolHelp' | 'unknown', … }.
 * Built-in names are reserved: a tool row cannot take one.
 */
export function route(argv, tools = TOOLS) {
  const [name, ...args] = argv;
  if (name === undefined) return { kind: 'help', exitCode: 2 };
  if (name === 'help' || name === '--help' || name === '-h') return { kind: 'help', exitCode: 0 };
  if (BUILTINS.includes(name)) return { kind: 'builtin', command: name, args };
  const tool = tools.find((t) => t.name === name);
  if (tool && args.length === 1 && (args[0] === '--help' || args[0] === '-h')) return { kind: 'toolHelp', tool };
  if (tool) return { kind: 'tool', tool, args };
  return { kind: 'unknown', name };
}

/**
 * A tool's help: the comment block at the head of its program (after the
 * shebang), comment markers stripped — each tool documents its usage there.
 */
export function toolHeader(source) {
  const lines = source.split('\n');
  let i = lines[0]?.startsWith('#!') ? 1 : 0;
  const out = [];
  if (lines[i]?.trim().startsWith('/**')) {
    for (i += 1; i < lines.length && !lines[i].trim().startsWith('*/'); i++) out.push(lines[i].replace(/^\s*\* ?/, ''));
  } else {
    const marker = lines[i]?.trim().startsWith('//') ? /^\s*\/\/ ?/ : /^\s*# ?/;
    for (; i < lines.length && marker.test(lines[i]) && lines[i].trim() !== ''; i++) out.push(lines[i].replace(marker, ''));
  }
  return out.join('\n').trim();
}

/** The command line a tool row runs, as { cmd, args }. */
export function toolCommand(tool, args, pluginRoot) {
  const file = join(pluginRoot, tool.path);
  if (tool.run === 'node') return { cmd: process.execPath, args: [file, ...args] };
  if (tool.run === 'sh') return { cmd: 'sh', args: [file, ...args] };
  return { cmd: file, args };
}

function docsCommand(args, io) {
  const [sub, ...rest] = args;
  if (sub !== 'path') throw new UsageError(`docs: unknown subcommand "${sub ?? ''}" (path)`);
  if (rest.length !== 1) throw new UsageError('usage: session-retro docs path <name>');
  io.out(docPath(io.pluginRoot, rest[0]));
  return 0;
}

/** `config show`: the effective settings of the project the command runs in. */
function configCommand(args, io) {
  const [sub, ...rest] = args;
  if (sub !== 'show') throw new UsageError(`config: unknown subcommand "${sub ?? ''}" (show)`);
  let json = false;
  let settingsFile = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--json') json = true;
    else if (rest[i] === '--settings' && rest[i + 1]) settingsFile = rest[++i];
    else throw new UsageError(`config show: unknown argument "${rest[i]}" (takes --json, --settings <file>)`);
  }
  const config = loadConfig({ cwd: io.cwd, env: io.env, settingsFile });
  io.out(json ? JSON.stringify(configAsJson(config), null, 2) : describeConfig(config).join('\n'));
  return 0;
}

/** Runs a tool row's program with the caller's cwd, arguments and stdio; resolves with its exit code. */
export function runTool(tool, args, { pluginRoot, cwd = process.cwd(), env = process.env, stdio = 'inherit' }) {
  const file = join(pluginRoot, tool.path);
  if (!existsSync(file)) {
    return Promise.reject(new RetroError(`${tool.name}: ${tool.missing || `${tool.path} is not in this copy of the plugin`}`, { exitCode: 127 }));
  }
  const { cmd, args: argv } = toolCommand(tool, args, pluginRoot);
  return new Promise((resolveCode, reject) => {
    const child = spawn(cmd, argv, { cwd, env: { ...env, SESSION_RETRO_PLUGIN_ROOT: pluginRoot }, stdio });
    // The terminal's Ctrl-C reaches the child directly; the dispatcher waits for it.
    const ignore = () => {};
    const forward = (sig) => child.kill(sig);
    process.on('SIGINT', ignore);
    process.on('SIGTERM', forward);
    const done = () => {
      process.off('SIGINT', ignore);
      process.off('SIGTERM', forward);
    };
    child.on('error', (err) => {
      done();
      reject(new RetroError(`${tool.name}: could not start ${cmd}: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      done();
      resolveCode(code ?? 128 + (constants.signals[signal] || 0));
    });
  });
}

/**
 * Runs the command `argv` asks for and returns its exit code. `io` carries the
 * plugin root, the working directory, the environment and the two writers.
 */
export async function main(argv, io) {
  const ctx = {
    cwd: process.cwd(),
    env: process.env,
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
    tools: TOOLS,
    ...io,
  };
  const r = route(argv, ctx.tools);
  try {
    if (r.kind === 'help') {
      (r.exitCode === 0 ? ctx.out : ctx.err)(usage(ctx.pluginRoot, ctx.tools));
      return r.exitCode;
    }
    if (r.kind === 'unknown') {
      ctx.err(`session-retro: unknown command "${r.name}"`);
      ctx.err(usage(ctx.pluginRoot, ctx.tools));
      return 1;
    }
    if (r.kind === 'toolHelp') {
      const file = join(ctx.pluginRoot, r.tool.path);
      if (!existsSync(file)) throw new RetroError(`${r.tool.name}: ${r.tool.missing || `${r.tool.path} is not in this copy of the plugin`}`, { exitCode: 127 });
      ctx.out(toolHeader(readFileSync(file, 'utf8')) || r.tool.summary);
      return 0;
    }
    if (r.kind === 'tool') return await runTool(r.tool, r.args, { pluginRoot: ctx.pluginRoot, cwd: ctx.cwd, env: ctx.env, stdio: ctx.stdio });
    if (r.command === 'config') return configCommand(r.args, ctx);
    if (r.command === 'docs') return docsCommand(r.args, ctx);
    if (r.command === 'setup') return setupCommand(r.args, ctx);
    throw new Error(`unrouted command ${r.command}`);
  } catch (err) {
    if (err instanceof RetroError) {
      ctx.err(`session-retro: ${err.message}`);
      for (const d of err.details) ctx.err(`  ${d}`);
      return err.exitCode;
    }
    throw err;
  }
}
