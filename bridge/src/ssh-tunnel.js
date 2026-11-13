/**
 * SSH local port forwarding for remote DSH hosts.
 *
 * The bridge itself remains a normal local WebSocket/HTTP server for the
 * headset; only the DSH side is reached through an SSH tunnel:
 *
 *   bridge -> 127.0.0.1:<ephemeral> -> ssh -> remote 127.0.0.1:<dshPort>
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

/**
 * Open a local TCP listener whose connections are forwarded to `remoteHost:remotePort`
 * through an SSH connection.
 *
 * @param {{
 *   host:string, port?:number, username:string,
 *   password?:string, privateKeyPath?:string, passphrase?:string,
 *   privateKey?:string|Buffer,
 *   hostFingerprint?:string,
 *   remoteHost?:string, remotePort?:number,
 *   readyTimeoutMs?:number,
 *   log?:(line:string)=>void,
 * }} options
 * @returns {Promise<{port:number, fingerprint:string|null, localHost:string, close:()=>Promise<void>}>}
 */
export async function openSshTunnel(options) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const host = String(options.host ?? '').trim();
  const username = String(options.username ?? '').trim();
  const port = Number(options.port ?? 22);
  const remoteHost = String(options.remoteHost ?? '127.0.0.1');
  const remotePort = Number(options.remotePort ?? 10039);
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
      'SSH authentication required: pass --ssh-key <path> or --ssh-password <password> (or SSH agent)',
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

  const client = new Client();
  const sockets = new Set();
  let closed = false;
  let server = null;

  const destroySockets = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };

  const clientReady = new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    client.once('ready', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    client.once('error', (error) => {
      if (!settled) {
        fail(new SshTunnelError(`SSH connection failed: ${error.message}`, 'ssh-connect-failed'));
        return;
      }
      // After ready, a later error is logged and the tunnel is closed.
      log(`[ssh] connection error: ${error.message}`);
    });
    client.once('close', () => {
      if (!settled) {
        fail(new SshTunnelError('SSH connection closed before authentication completed', 'ssh-closed'));
      } else if (!closed) {
        log('[ssh] connection closed');
      }
    });
    client.connect(connectConfig);
  });

  try {
    await clientReady;
  } catch (error) {
    client.end();
    throw error;
  }

  try {
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      client.forwardOut(
        socket.remoteAddress ?? '127.0.0.1',
        socket.remotePort ?? 0,
        remoteHost,
        remotePort,
        (error, stream) => {
          if (error) {
            log(`[ssh] forward failed: ${error.message}`);
            socket.destroy();
            return;
          }
          stream.on('error', () => {});
          socket.pipe(stream).pipe(socket);
        },
      );
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (error) {
    await new Promise((resolve) => server?.close(resolve) ?? resolve());
    client.end();
    throw new SshTunnelError(`cannot open local tunnel socket: ${error.message}`, 'ssh-listen-failed');
  }

  const address = server.address();
  const localPort = typeof address === 'object' && address ? address.port : 0;
  if (!localPort) {
    server.close();
    client.end();
    throw new SshTunnelError('local tunnel socket has no port', 'ssh-listen-failed');
  }

  const close = async () => {
    if (closed) return;
    closed = true;
    destroySockets();
    await new Promise((resolve) => server?.close(resolve) ?? resolve());
    client.end();
  };

  log(`[ssh] tunnel ready: 127.0.0.1:${localPort} -> ${username}@${host}:${port} -> ${remoteHost}:${remotePort}`);
  if (observedFingerprint) {
    log(`[ssh] host key ${observedFingerprint}${expectedFingerprint ? ' (verified)' : ' (not pinned; verify it on first use)'}`);
  }

  return { port: localPort, localHost: '127.0.0.1', fingerprint: observedFingerprint, close };
}
