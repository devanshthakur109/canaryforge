/* global process, setTimeout */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const PROXY_DIST_ENTRY = path.join(ROOT_DIR, 'apps', 'proxy', 'dist', 'server.js');

const ANSI = {
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

function loadDotEnv(filePath) {
  if (!existsSync(filePath)) {
    return;
  }
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) {
      continue;
    }
    let value = line.slice(eqIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function checkPort(host, port, timeoutMs = 1_500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function pipePrefixed(stream, prefix, color) {
  if (!stream) {
    return;
  }
  const rl = readline.createInterface({ input: stream });
  rl.on('line', (line) => {
    process.stdout.write(`${color}[${prefix}]${ANSI.reset} ${line}\n`);
  });
}

function terminateChildTree(child) {
  if (!child || child.exitCode !== null || child.killed) {
    return;
  }
  if (process.platform === 'win32' && child.pid !== undefined) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Process may already have exited.
  }
}

async function main() {
  loadDotEnv(ENV_PATH);

  const postgresPort = Number.parseInt(process.env.POSTGRES_PORT ?? '5432', 10);
  const redisPort = Number.parseInt(process.env.REDIS_PORT ?? '6379', 10);

  const [pgUp, redisUp] = await Promise.all([
    checkPort('127.0.0.1', postgresPort),
    checkPort('127.0.0.1', redisPort),
  ]);

  if (!pgUp || !redisUp) {
    const missing = [];
    if (!pgUp) {
      missing.push(`Postgres (127.0.0.1:${postgresPort})`);
    }
    if (!redisUp) {
      missing.push(`Redis (127.0.0.1:${redisPort})`);
    }
    process.stderr.write(
      `${ANSI.red}Required infrastructure is unreachable: ${missing.join(', ')}.${ANSI.reset}\n` +
        `Start local services first with: pnpm run infra:up\n`,
    );
    process.exit(1);
  }

  if (!existsSync(PROXY_DIST_ENTRY)) {
    process.stderr.write(
      `${ANSI.red}Compiled proxy entrypoint not found at apps/proxy/dist/server.js.${ANSI.reset}\n` +
        `Build it first with: pnpm --filter @canaryforge/proxy run build\n`,
    );
    process.exit(1);
  }

  const services = [
    {
      name: 'api',
      color: ANSI.cyan,
      cmd: 'pnpm',
      args: ['--filter', '@canaryforge/api', 'run', 'dev'],
    },
    {
      name: 'proxy',
      color: ANSI.green,
      cmd: 'pnpm',
      args: ['--filter', '@canaryforge/proxy', 'run', 'start'],
    },
    {
      name: 'web',
      color: ANSI.yellow,
      cmd: 'pnpm',
      args: ['--filter', '@canaryforge/web', 'run', 'dev'],
    },
  ];

  const isWin = process.platform === 'win32';
  const children = [];
  let shuttingDown = false;

  const shutdown = (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stdout.write(`\n${ANSI.yellow}Shutting down CanaryForge (${signal})...${ANSI.reset}\n`);
    for (const child of children) {
      terminateChildTree(child);
    }
    const timer = setTimeout(() => process.exit(0), 2_000);
    timer.unref();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  process.stdout.write(
    `${ANSI.green}Starting CanaryForge local stack (web:5173 · api:4000 · proxy:8080)...${ANSI.reset}\n`,
  );

  for (const service of services) {
    const child = spawn(service.cmd, service.args, {
      cwd: ROOT_DIR,
      env: process.env,
      shell: isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    pipePrefixed(child.stdout, service.name, service.color);
    pipePrefixed(child.stderr, service.name, service.color);

    child.on('exit', (code) => {
      if (!shuttingDown) {
        process.stderr.write(
          `${ANSI.red}[${service.name}] exited unexpectedly with code ${String(code ?? 'unknown')}${ANSI.reset}\n`,
        );
        shutdown(`${service.name}-exit`);
        process.exitCode = code ?? 1;
      }
    });
  }
}

main().catch((error) => {
  process.stderr.write(`dev-all launcher error: ${String(error)}\n`);
  process.exit(1);
});
