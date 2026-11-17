/**
 * DSH compatibility gate.
 *
 * The bridge talks to DSH's internal Web RPC (owner cookie + /api/<ns>/<method>
 * and the $events waterfall), not to a stable public API. DSH ships fast, so we:
 *  - record which versions we have actually tested;
 *  - classify unknown versions instead of silently assuming they work;
 *  - probe the features the cockpit depends on and degrade per feature.
 *
 * This module is intentionally dependency-free so the self-test and the live
 * engine share exactly the same policy.
 */

/** Exact DSH versions verified with the current bridge. */
export const TESTED_DSH_VERSIONS = ['0.2.2-rc.1', '0.2.2-rc.3'];

/**
 * @param {string|undefined|null} version
 * @returns {{version:string,status:'ok'|'untested'|'unsupported',testedVersions:string[],reason:string}}
 */
export function assessDshVersion(version) {
  const normalized = String(version ?? '').trim() || 'unknown';
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(normalized);
  if (!match) {
    return {
      version: normalized,
      status: 'untested',
      testedVersions: [...TESTED_DSH_VERSIONS],
      reason: '无法解析 DSH 版本号，按未测试版本处理',
    };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major === 0 && minor === 2) {
    if (TESTED_DSH_VERSIONS.includes(normalized)) {
      return {
        version: normalized,
        status: 'ok',
        testedVersions: [...TESTED_DSH_VERSIONS],
        reason: '已验证版本',
      };
    }
    return {
      version: normalized,
      status: 'untested',
      testedVersions: [...TESTED_DSH_VERSIONS],
      reason: `0.2.x 未逐版验证（已验证 ${TESTED_DSH_VERSIONS.join(', ')}），将尽力兼容`,
    };
  }
  if (major === 0 && minor < 2) {
    return {
      version: normalized,
      status: 'unsupported',
      testedVersions: [...TESTED_DSH_VERSIONS],
      reason: '0.2 之前的版本缺少本桥依赖的 RPC/projections，无法兼容',
    };
  }
  return {
    version: normalized,
    status: 'untested',
    testedVersions: [...TESTED_DSH_VERSIONS],
    reason: `未测试的版本线 ${major}.${minor}，将探测能力并按需降级`,
  };
}

/** @returns {{auth:boolean,sessionList:null|boolean,projections:null|boolean,account:null|boolean,events:null|boolean,prompt:string}} */
export function emptyFeatures() {
  return {
    auth: false,
    sessionList: null,
    projections: null,
    account: null,
    events: null,
    prompt: 'not-probed',
  };
}

/**
 * Derive the overall compatibility status from the version assessment and probes.
 * @param {string} versionStatus
 * @param {ReturnType<typeof emptyFeatures>} features
 * @returns {'probing'|'ok'|'untested'|'degraded'|'unsupported'}
 */
export function computeCompatStatus(versionStatus, features) {
  if (versionStatus === 'unsupported') return 'unsupported';
  if (features.auth === false) return 'degraded';
  if (features.sessionList === null) return 'probing';
  if (features.sessionList === false) return 'degraded';
  if (features.projections === false && features.sessionList === true) return 'degraded';
  if (versionStatus === 'untested') return 'untested';
  return 'ok';
}
