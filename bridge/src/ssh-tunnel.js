/**
 * SSH local port forwarding for remote DSH hosts, with reconnect.
 *
 *   bridge -> 127.0.0.1:<stable local port> -> ssh -> remote 127.0.0.1:<dshPort>
 *
 * The local listener stays open while the SSH connection is re-established, so
 * the existing DSH client/auth cookie remains valid (same local authority).
 * New local sockets are queued briefly while SSH is down and then forwarded.
 *
 * Credentials never leave this process; only a SHA-256 host-key fingerprint is
 * logged (when available) so the user can verify the remote host.
 */
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { Client } from 'ssh2';

export class SshTunnelError extends Error {
  /**
   * @param {string} message human-readable, no secret material
   * @param {string} code stable error code
   */
  constructor(message, code) {
    super(message);
    this.name = 'SshTunnelError';
    this.code = code;
  }
}

/** @param {Buffer|string} key host-key blob @returns {string} SHA256:... */
export function fingerprintHostKey(key) {
  const buffer = Buffer.isBuffer(key) ? key : Buffer.from(key);
  return `SHA256:${crypto.createHash('sha256').update(buffer).digest('base64').replace(/=+$/, '')}`;
}

function normalizeFingerprint(value) {
  return String(value ?? '').trim().replace(/^SHA256:/i, '').replace(/=+$/, '');
}

function stripAnsi(text) {
  return String(text ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/**
 * Pull the DSH launch URL (the one containing a token query parameter) out of
 * the remote command output without logging the token.
 * @param {string} text
 * @returns {{url:string, token:string}|null}
 */
export function extractDshLaunchUrl(text) {
  const clean = stripAnsi(text);
  for (const match of clean.matchAll(/https?:\/\/[^\s"'<>`]+/g)) {
    try {
      const url = new URL(match[0]);
      const token = url.searchParams.get('token');
      if (token) return { url: url.toString(), token };
    } catch {
      // ignore malformed URL fragments
    }
  }
  return null;
}

/**
 * Open a local TCP listener whose connections are forwarded to `remoteHost:remotePort`
 * through an SSH connection. The tunnel reconnects in the background; the local port
 * and the returned handle stay the same.
 *
 * @param {{
 *   host:string, port?:number, username:string,
 *   password?:string, privateKeyPath?:string, passphrase?:string,
 *   privateKey?:string|Buffer,
 *   hostFingerprint?:string,
 *   remoteHost?:string, remotePort?:number,
 *   readyTimeoutMs?:number,
 *   reconnect?:boolean,
 *   startCommand?:string,
 *   startTimeoutMs?:number,
 *   log?:(line:string)=>void,
 * }} options
 * @returns {Promise<{port:number, fingerprint:string|null, localHost:string, connected:boolean, token:string|null, launchUrl:string|null, close:()=>Promise<void>}>}
 */
export async function openSshTunnel(options) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const host = String(options.host ?? '').trim();
  const username = String(options.username ?? '').trim();
  const port = Number(options.port ?? 22);
  const remoteHost = String(options.remoteHost ?? '127.0.0.1');
  const remotePort = Number(options.remotePort ?? 10039);
  const reconnectEnabled = options.reconnect !== false;
  if (!host) throw new SshTunnelError('SSH host is required (--ssh user@host)', 'ssh-host-missing');
  if (!username) throw new SshTunnelError('SSH username is required (--ssh user@host)', 'ssh-user-missing');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SshTunnelError('invalid SSH port (--ssh-port)', 'ssh-port-invalid');
  }
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new SshTunnelError('invalid remote DSH port (--ssh-remote-port)', 'ssh-remote-port-invalid');
  }

  const connectConfig = {
    host,
    port,
    username,
    readyTimeout: Math.max(3_000, Number(options.readyTimeoutMs ?? 15_000)),
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
  };
  if (options.privateKeyPath) {
    try {
      connectConfig.privateKey = fs.readFileSync(String(options.privateKeyPath));
    } catch (error) {
      throw new SshTunnelError(
        `cannot read SSH private key at ${options.privateKeyPath} (${error.code ?? 'read-error'})`,
        'ssh-key-unreadable',
      );
    }
  } else if (options.privateKey) {
    connectConfig.privateKey = options.privateKey;
  }
  if (options.passphrase) connectConfig.passphrase = String(options.passphrase);
  if (options.password) connectConfig.password = String(options.password);
  if (!connectConfig.privateKey && !connectConfig.password) {
    throw new SshTunnelError(
      'SSH authentication required: pass --ssh-key <path> or --ssh-password <password>',
      'ssh-auth-missing',
    );
  }

  const expectedFingerprint = normalizeFingerprint(options.hostFingerprint);
  let observedFingerprint = null;
  connectConfig.hostVerifier = (key) => {
    observedFingerprint = fingerprintHostKey(key);
    if (!expectedFingerprint) return true;
    return normalizeFingerprint(observedFingerprint) === expectedFingerprint;
  };

  /** @type {net.Server|null} */
  let server = null;
  let localPort = 0;
  let client = null;
  let clientReady = false;
  let closed = false;
  let established = false;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let managedStream = null;
  let managedStarted = false;
  let managedToken = null;
  let managedUrl = null;
  /** @type {Set<net.Socket>} */
  const activeSockets = new Set();
  /** @type {Array<{socket:net.Socket, timer:NodeJS.Timeout}>} */
  const pendingSockets = [];

  const destroySocket = (socket) => {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  };

  const clearPending = () => {
    for (const entry of pendingSockets.splice(0)) {
      clearTimeout(entry.timer);
      destroySocket(entry.socket);
    }
  };

  const destroyActive = () => {
    for (const socket of activeSockets) destroySocket(socket);
    activeSockets.clear();
  };

  const flushPending = () => {
    if (!clientReady || !client) return;
    for (const entry of pendingSockets.splice(0)) {
      clearTimeout(entry.timer);
      forward(entry.socket);
    }
  };

  /**
   * @param {net.Socket} socket
   */
  const forward = (socket) => {
    if (closed || !clientReady || !client) {
      destroySocket(socket);
      return;
    }
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
    socket.on('error', () => {});
    client.forwardOut(
      socket.remoteAddress ?? '127.0.0.1',
      socket.remotePort ?? 0,
      remoteHost,
      remotePort,
      (error, stream) => {
        if (error) {
          log(`[ssh] forward failed: ${error.message}`);
          destroySocket(socket);
          return;
        }
        stream.on('error', () => {});
        socket.pipe(stream).pipe(socket);
      },
    );
  };

  const onIncoming = (socket) => {
    if (closed) {
      destroySocket(socket);
      return;
    }
    if (clientReady) {
      forward(socket);
      return;
    }
    if (pendingSockets.length >= 64) {
      const oldest = pendingSockets.shift();
      if (oldest) {
        clearTimeout(oldest.timer);
        destroySocket(oldest.socket);
      }
    }
    const timer = setTimeout(() => {
      const index = pendingSockets.findIndex((entry) => entry.socket === socket);
      if (index >= 0) pendingSockets.splice(index, 1);
      destroySocket(socket);
    }, 10_000);
    if (typeof timer.unref === 'function') timer.unref();
    pendingSockets.push({ socket, timer });
  };

  const scheduleReconnect = () => {
    if (closed || !reconnectEnabled || reconnectTimer) return;
    const delay = Math.min(15_000, 1_000 * 2 ** Math.min(reconnectAttempt, 4));
    reconnectAttempt += 1;
    log(`[ssh] reconnect in ${delay}ms (attempt ${reconnectAttempt})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectOnce(true).catch((error) => {
        log(`[ssh] reconnect failed: ${error?.message ?? error}`);
        scheduleReconnect();
      });
    }, delay);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  };

  /**
   * Run the optional remote start command and capture the DSH launch URL/token
   * from its output. The command is kept running over the same SSH connection.
   * @param {Client} sshClient
   * @returns {Promise<{url:string, token:string}>}
   */
  const startManagedDsh = (sshClient) => {
    const command = String(options.startCommand ?? '').trim();
    if (!command) return Promise.reject(new SshTunnelError('remote start command is empty', 'ssh-start-empty'));
    const timeoutMs = Math.max(5_000, Number(options.startTimeoutMs ?? 30_000));
    log(`[ssh] starting remote DSH: ${command}`);
    return new Promise((resolve, reject) => {
      let settled = false;
      let output = '';
      let stream = null;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
      };
      const fail = (message, code) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          stream?.signal?.('INT');
          stream?.close?.();
        } catch {
          // ignore
        }
        reject(new SshTunnelError(message, code));
      };
      const inspect = () => {
        if (settled) return;
        const launch = extractDshLaunchUrl(output);
        if (!launch) return;
        settled = true;
        cleanup();
        managedToken = launch.token;
        managedUrl = launch.url;
        log('[ssh] remote DSH started; launch token acquired');
        resolve(launch);
      };
      timer = setTimeout(() => {
        fail(
          `remote DSH did not print a launch URL within ${Math.round(timeoutMs / 1000)}s; use --ssh-command with the full dsh path or start DSH manually`,
          'ssh-start-timeout',
        );
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      sshClient.exec(command, { pty: false }, (error, channel) => {
        if (error) {
          fail(`cannot run remote start command: ${error.message}`, 'ssh-start-failed');
          return;
        }
        stream = channel;
        managedStream = channel;
        channel.on('data', (chunk) => {
          output += String(chunk);
          if (output.length > 128 * 1024) output = output.slice(-128 * 1024);
          inspect();
        });
        channel.stderr.on('data', (chunk) => {
          output += String(chunk);
          if (output.length > 128 * 1024) output = output.slice(-128 * 1024);
          inspect();
        });
        channel.on('error', (streamError) => {
          fail(`remote DSH command failed: ${streamError.message}`, 'ssh-start-failed');
        });
        channel.on('close', () => {
          managedStream = null;
          if (!settled) {
            fail(
              'remote DSH start command exited before printing a launch URL; check the remote command',
              'ssh-start-exited',
            );
          }
        });
      });
    });
  };

  /**
   * @param {boolean} isReconnect
   * @returns {Promise<void>}
   */
  const connectOnce = async (isReconnect) => {
    if (closed) return;
    const next = new Client();
    client = next;
    let settled = false;
    await new Promise((resolve, reject) => {
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(
          error instanceof SshTunnelError
            ? error
            : new SshTunnelError(`SSH connection failed: ${error.message}`, 'ssh-connect-failed'),
        );
      };
      next.once('ready', () => {
        void (async () => {
          if (closed) {
            next.end();
            reject(new SshTunnelError('SSH tunnel closed during connect', 'ssh-closed'));
            return;
          }
          try {
            if (options.startCommand && !managedStarted) {
              await startManagedDsh(next);
              managedStarted = true;
            }
          } catch (error) {
            fail(error);
            try {
              next.end();
            } catch {
              // ignore
            }
            return;
          }
          if (closed) {
            next.end();
            reject(new SshTunnelError('SSH tunnel closed during connect', 'ssh-closed'));
            return;
          }
          settled = true;
          clientReady = true;
          established = true;
          reconnectAttempt = 0;
          log(isReconnect
            ? '[ssh] reconnected'
            : `[ssh] tunnel ready: 127.0.0.1:${localPort} -> ${username}@${host}:${port} -> ${remoteHost}:${remotePort}`);
          if (observedFingerprint) {
            log(`[ssh] host key ${observedFingerprint}${expectedFingerprint ? ' (verified)' : ' (not pinned; verify on first use)'}`);
          }
          flushPending();
          resolve();
        })();
      });
      next.once('error', (error) => {
        if (!settled) {
          fail(error);
        } else {
          log(`[ssh] connection error: ${error.message}`);
        }
      });
      next.once('close', () => {
        if (client !== next) return;
        client = null;
        clientReady = false;
        destroyActive();
        if (closed) return;
        if (!settled) {
          fail(new SshTunnelError('SSH connection closed before authentication completed', 'ssh-closed'));
          return;
        }
        if (!established) return;
        log('[ssh] connection closed; will reconnect');
        scheduleReconnect();
      });
      next.connect(connectConfig);
    });
  };

  server = net.createServer(onIncoming);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  localPort = typeof address === 'object' && address ? address.port : 0;
  if (!localPort) {
    server.close();
    throw new SshTunnelError('local tunnel socket has no port', 'ssh-listen-failed');
  }

  try {
    await connectOnce(false);
  } catch (error) {
    closed = true;
    await new Promise((resolve) => server.close(resolve));
    client?.end();
    throw error;
  }

  const close = async () => {
    if (closed) return;
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    destroyActive();
    clearPending();
    try {
      managedStream?.signal?.('INT');
      managedStream?.close?.();
    } catch {
      // ignore
    }
    managedStream = null;
    await new Promise((resolve) => server.close(resolve));
    client?.end();
  };

  return {
    port: localPort,
    localHost: '127.0.0.1',
    get connected() {
      return clientReady;
    },
    get fingerprint() {
      return observedFingerprint;
    },
    get token() {
      return managedToken;
    },
    get launchUrl() {
      return managedUrl;
    },
    get managed() {
      return managedStarted;
    },
    close,
  };
}
