#!/usr/bin/env bun
/**
 * `lw`: lofiwave's command line, on every run's PATH (a shim in DATA_DIR/bin, see src/lw.ts). It talks to the console
 * that started the run with the run's own environment; in your own terminal, link the shim onto your PATH.
 */
import { keysCommand, KEYS_HELP } from "./lw-keys";
import { SESSION_COMMANDS, SESSIONS_HELP } from "./lw-sessions";
import { watchCommand, WATCH_HELP } from "./lw-watch";
import { browserCommand, BROWSER_HELP } from "./lw-browser";
import { presetsCommand, restartCommand, PRESETS_HELP } from "./lw-presets";

const HELP = `lw: lofiwave from the command line

${SESSIONS_HELP}
${KEYS_HELP}
${WATCH_HELP}
${PRESETS_HELP}
${BROWSER_HELP}`;

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case undefined: case "help": case "--help": case "-h":
    console.log(HELP);
    break;
  case "keys": case "key": case "secrets":
    await keysCommand(rest);
    break;
  case "watch": case "watches":
    await watchCommand(rest);
    break;
  case "browser": case "browsers":
    await browserCommand(rest);
    break;
  case "presets": case "preset":
    await presetsCommand(rest);
    break;
  case "restart":
    await restartCommand(rest);
    break;
  case "ls": case "start": case "send": case "wait": case "log": case "stop": case "open":
    await SESSION_COMMANDS[cmd](rest);
    break;
  default:
    console.error(`lw: unknown command "${cmd}" (lw help)`);
    process.exit(1);
}
