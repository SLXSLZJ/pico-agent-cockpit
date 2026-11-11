/**
 * LAN pairing + discovery.
 *
 * Goal: the headset should never ask the user to type an IP or copy a token.
 * Flow:
 *   1. app broadcasts a UDP probe on port 8766;
 *   2. bridge replies with its LAN announce (name / httpPort / wsPort);
 *   3. app POSTs the 4-digit PIN shown in the bridge console to /pair;
 *   4. bridge returns a long-lived device token, stored hashed on disk;
 *   5. app connects ws://<pc>:<wsPort>/ws?token=<deviceToken>.
 *
 * The PIN is never announced over the network and rotates after each pairing.
 */
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DISCOVERY_SERVICE = 'pico-agent-bridge';
export const DEFAULT_DISCOVERY_PORT = 8766;
const PIN_TTL_MS = 30 * 60 * 1000;
const PIN_REFRESH_TICK_MS = 15_000;
const MAX_PIN_ATTEMPTS = 8;
const DEVICES_VERSION = 1;

/** @param {unknown} value @param {number} max */
function clampText(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

/** @returns {string} */
function randomPin() {
  return String(crypto.randomInt(0, 10_000)).padStart(4, '0');
}

/** @returns {string} */
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export class PairingManager {
  /**
   * @param {{
   *   devToken:string,
   *   pin?:string,
   *   devicesPath?:string,
   *   pinTtlMs?:number,
   *   log?:(line:string)=>void,
   * }} options
   */
  constructor({ devToken, pin, devicesPath, pinTtlMs = PIN_TTL_MS, log = () => {} }) {
    this.devToken = devToken;
    this.devicesPath = devicesPath ?? path.join(os.homedir(), '.pico-space-bridge', 'devices.json');
    this.pinTtlMs = pinTtlMs;
    this.log = log;
    this.devices = this._loadDevices();
    this.pin = /^\d{4}$/.test(String(pin ?? '')) ? String(pin) : randomPin();
    this.pinExpiresAt = Date.now() + this.pinTtlMs;
    this.attempts = 0;
    // 配对码过期后自动换新并在控制台打印，避免用户看着旧码一直失败。
    this._refreshTimer = setInterval(() => this._refreshIfExpired(), PIN_REFRESH_TICK_MS);
    if (this._refreshTimer.unref) this._refreshTimer.unref();
  }

  /** 过期自动换码；控制台会打印新码，无需重启桥。 */
  _refreshIfExpired() {
    if (Date.now() < this.pinExpiresAt) return;
    this.log('[pair] 配对码已过期，自动生成新配对码（无需重启桥）');
    this.rotatePin();
  }

  stop() {
    if (this._refreshTimer) clearInterval(this._refreshTimer);
    this._refreshTimer = null;
  }

  get pinInfo() {
    return { pin: this.pin, expiresAt: this.pinExpiresAt };
  }

  /** @returns {string} */
  rotatePin() {
    this.pin = randomPin();
    this.pinExpiresAt = Date.now() + this.pinTtlMs;
    this.attempts = 0;
    this.log(`[pair] 新配对码：${this.pin}（${Math.round(this.pinTtlMs / 60_000)} 分钟内有效）`);
    return this.pin;
  }

  /** @returns {Array<object>} */
  _loadDevices() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.devicesPath, 'utf8'));
      if (Array.isArray(parsed?.devices)) return parsed.devices.filter((d) => typeof d?.tokenHash === 'string');
    } catch {
      /* first run / corrupt file: start empty */
    }
    return [];
  }

  _saveDevices() {
    try {
      const file = this.devicesPath;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ version: DEVICES_VERSION, devices: this.devices }, null, 2));
    } catch (error) {
      this.log(`[pair] 设备列表保存失败：${String(error?.message ?? error).slice(0, 80)}`);
    }
  }

  /** @param {string} token */
  isValidToken(token) {
    if (!token) return false;
    if (token === this.devToken) return true;
    const hashed = hashToken(token);
    return this.devices.some((device) => device.tokenHash === hashed);
  }

  /**
   * @param {{pin?:string,name?:string}} request
   * @returns {{ok:true,token:string,name:string}|{ok:false,status:number,error:string,message:string}}
   */
  pair(request = {}) {
    const now = Date.now();
    if (now > this.pinExpiresAt) {
      this.log('[pair] 收到已过期的配对码，已生成新的配对码');
      this.rotatePin();
      return {
        ok: false,
        status: 400,
        error: 'pin_expired',
        message: '配对码已过期，PC 桥窗口已打印新的 4 位配对码，请查看最新一行',
      };
    }
    if (this.attempts >= MAX_PIN_ATTEMPTS) {
      return {
        ok: false,
        status: 429,
        error: 'too_many_attempts',
        message: '配对码尝试次数过多，请在 PC 桥窗口重启桥或等待新的配对码',
      };
    }
    const submitted = String(request.pin ?? '').trim();
    if (submitted !== this.pin) {
      this.attempts += 1;
      if (this.attempts >= MAX_PIN_ATTEMPTS) {
        return { ok: false, status: 429, error: 'too_many_attempts', message: '配对码尝试次数过多' };
      }
      return { ok: false, status: 400, error: 'invalid_pin', message: '配对码错误，请核对 PC 桥窗口里的 4 位数字' };
    }

    const token = crypto.randomBytes(32).toString('hex');
    const name = clampText(request.name, 40) || 'PICO Headset';
    this.devices.push({
      id: crypto.randomUUID(),
      name,
      tokenHash: hashToken(token),
      createdAt: now,
    });
    this._saveDevices();
    this.attempts = 0;
    this.log(`[pair] 已配对「${name}」，当前共 ${this.devices.length} 台设备`);
    this.rotatePin();
    return { ok: true, token, name };
  }

  /** @returns {{devices:number,pinExpiresAt:number,attempts:number}} */
  getHealth() {
    return {
      enabled: true,
      devices: this.devices.length,
      pinExpiresAt: this.pinExpiresAt,
      attempts: this.attempts,
    };
  }
}

/** UDP responder for headset discovery probes. */
export class DiscoveryResponder {
  /**
   * @param {{
   *   port?:number, httpPort:number, wsPort?:number,
   *   name?:string, version:string, log?:(line:string)=>void,
   * }} options
   */
  constructor({ port = DEFAULT_DISCOVERY_PORT, httpPort, wsPort, name, version, log = () => {} }) {
    this.port = port;
    this.httpPort = httpPort;
    this.wsPort = wsPort ?? httpPort;
    this.name = name ?? os.hostname();
    this.version = version;
    this.log = log;
    this.socket = null;
  }

  start() {
    return new Promise((resolve) => {
      const socket = dgram.createSocket('udp4');
      this.socket = socket;
      socket.on('error', (error) => {
        this.log(`[discovery] UDP ${this.port} 错误：${String(error?.message ?? error).slice(0, 80)}（配对码仍可手动使用）`);
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        this.socket = null;
        resolve(false);
      });
      socket.on('message', (message, remote) => {
        let probe;
        try {
          probe = JSON.parse(message.toString('utf8'));
        } catch {
          return;
        }
        if (probe?.service !== DISCOVERY_SERVICE || probe?.type !== 'probe') return;
        const announce = JSON.stringify({
          service: DISCOVERY_SERVICE,
          type: 'announce',
          protocol: 1,
          name: this.name,
          httpPort: this.httpPort,
          wsPort: this.wsPort,
          version: this.version,
        });
        socket.send(announce, remote.port, remote.address);
      });
      socket.bind(this.port, '0.0.0.0', () => {
        try {
          socket.setBroadcast(true);
        } catch {
          /* ignore */
        }
        this.log(`[discovery] UDP ${this.port} 已监听（头显可自动发现本机）`);
        resolve(true);
      });
    });
  }

  stop() {
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
  }
}
