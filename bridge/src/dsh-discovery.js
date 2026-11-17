/**
 * Best-effort discovery of the local DSH Web endpoint.
 *
 * DSH Desktop may bind a random loopback port (for example 14640) instead of the
 * historical 10039 default. The bridge should not require users to find that port
 * manually: enumerate listening TCP ports owned by the DSH process and probe the
 * loopback HTTP endpoint. Explicit --dsh-url always wins.
 */
import { execFileSync } from 'node:child_process';
import http from 'node:http';

const DEFAULT_CANDIDATES = [10039, 14640];

function probePort(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: '/', timeout: timeoutMs, headers: { accept: 'text/html' } },
      (response) => {
        const status = Number(response.statusCode) || 0;
        response.resume();
        request.destroy();
        resolve(status >= 200 && status < 500 ? status : null);
      },
    );
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
  });
}

/** @returns {Set<number>} listening loopback/all-interface ports owned by DSH PIDs */
function windowsDshPorts() {
  const pids = new Set();
  try {
    const output = execFileSync(
      'tasklist',
      ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true },
    );
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(/^"[^"]+","(\d+)"/);
      if (match) pids.add(match[1]);
    }
  } catch {
    return new Set();
  }
  if (pids.size === 0) return new Set();
  const ports = new Set();
  try {
    const output = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
      if (!match) continue;
      const port = Number(match[1]);
      const pid = match[2];
      if (port > 0 && pids.has(pid)) ports.add(port);
    }
  } catch {
    return new Set();
  }
  return ports;
}

function unixDshPorts() {
  const ports = new Set();
  try {
    const output = execFileSync('ss', ['-ltnp'], { encoding: 'utf8', windowsHide: true });
    for (const line of output.split(/\r?\n/)) {
      if (!/DeepSeek|dsh/i.test(line)) continue;
      const match = line.match(/:(\d+)\s/);
      if (match) ports.add(Number(match[1]));
    }
  } catch {
    /* ss may not exist */
  }
  return ports;
}

/**
 * @param {{explicitUrl?:string, log?:(line:string)=>void}} [options]
 * @returns {Promise<{url:string, source:string}>}
 */
export async function discoverDshUrl(options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  if (options.explicitUrl && options.explicitUrl !== 'auto') {
    return { url: options.explicitUrl, source: 'explicit' };
  }
  const envUrl = process.env.PICO_DSH_URL || process.env.DSH_WEB_URL || process.env.DSH_URL;
  if (envUrl) return { url: envUrl, source: 'env' };

  const platformPorts = process.platform === 'win32' ? windowsDshPorts() : unixDshPorts();
  const ports = [...platformPorts].sort((left, right) => left - right);
  for (const port of [...new Set([...ports, ...DEFAULT_CANDIDATES])]) {
    const status = await probePort(port);
    if (status !== null) {
      log(`[auth] detected local DSH at http://127.0.0.1:${port} (HTTP ${status})`);
      return { url: `http://127.0.0.1:${port}`, source: platformPorts.has(port) ? 'process' : 'fallback' };
    }
  }
  log('[auth] no running local DSH endpoint detected; trying http://127.0.0.1:10039');
  return { url: 'http://127.0.0.1:10039', source: 'fallback' };
}
