import { spawn } from 'node:child_process';
import { RESTART_EXIT_CODE } from './envStore.js';

// Runs server.js as a child process and starts it again when it exits with
// RESTART_EXIT_CODE. This is what lets the Environment page restart the server
// without anyone going back to the terminal. Any other exit ends the supervisor.

const SERVER_ENTRY = 'server.js';
const ENV_FILE = '.env';
const RESTART_DELAY_MS = 500;

let child = null;
let stopping = false;

function log(message) {
  console.log(`[${new Date().toISOString()}] [SUPERVISOR] ${message}`);
}

function startServer() {
  // SUPERVISED tells the server that a restart request will actually be honoured.
  child = spawn(process.execPath, [`--env-file=${ENV_FILE}`, SERVER_ENTRY], {
    stdio: 'inherit',
    env: { ...process.env, SUPERVISED: '1' }
  });

  child.on('error', (error) => {
    console.error(`[${new Date().toISOString()}] [SUPERVISOR] Could not start ${SERVER_ENTRY}: ${error.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    child = null;

    if (!stopping && code === RESTART_EXIT_CODE) {
      log('Restarting the server...');
      setTimeout(startServer, RESTART_DELAY_MS);
      return;
    }

    process.exit(code ?? (signal ? 1 : 0));
  });
}

function stop(signal) {
  stopping = true;

  if (!child) {
    process.exit(0);
  }

  // On Windows, Ctrl+C already reaches the child, and child.kill() would end it
  // abruptly instead of letting it close the browser, so it is not forwarded there.
  if (process.platform !== 'win32' || signal !== 'SIGINT') {
    child.kill(signal);
  }
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));

startServer();
