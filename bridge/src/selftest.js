/**
 * `--self-test`: probe the local DSH instance and print a capability matrix.
 *
 * This is intentionally non-destructive: it reads version, session list,
 * projections and account state, and briefly opens the $events stream. It never
 * sends prompts or approvals, so it is safe to run on a judge's machine or next
 * to a running bridge.
 */
import { authenticate } from './auth.js';
import { DshClient, DshEventStream } from './dsh.js';
import { assessDshVersion, computeCompatStatus, emptyFeatures } from './compat.js';

const withTimeout = (ms, promise) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)),
  ]);

/**
 * @param {{dshUrl:string,dshToken?:string,credentialsPath?:string,log?:(line:string)=>void}} options
 * @returns {Promise<{ok:boolean,exitCode:number,status:string,features:object,version:string,lines:string[]}>}
 */
export async function runSelfTest(options) {
  const lines = [];
  const emit = (line) => {
    lines.push(line);
    process.stdout.write(`${line}\n`);
  };
  const features = emptyFeatures();

  emit('PICO Spatial Bridge — DSH compatibility self-test');
  emit(`DSH URL       : ${options.dshUrl}`);

  let auth;
  try {
    auth = await withTimeout(8_000, authenticate({
      dshUrl: options.dshUrl,
      dshToken: options.dshToken,
      credentialsPath: options.credentialsPath,
      log: () => {},
    }));
    features.auth = true;
    emit(`auth          : OK (${auth.via})`);
  } catch (error) {
    emit(`auth          : FAIL (${String(error?.message ?? error).slice(0, 120)})`);
    emit('verdict       : unsupported (bridge cannot reach DSH)');
    return { ok: false, exitCode: 2, status: 'unsupported', features, version: 'unknown', lines };
  }

  const dsh = new DshClient({
    baseUrl: auth.baseUrl,
    authority: auth.authority,
    cookie: auth.cookie,
    clientVersion: 'pico-bridge-selftest',
    log: () => {},
  });

  let version = 'unknown';
  let versionAssessed = assessDshVersion('unknown');
  try {
    version = await withTimeout(8_000, dsh.fetchVersion());
    versionAssessed = assessDshVersion(version);
    emit(`DSH version   : ${version} (${versionAssessed.status})`);
    if (versionAssessed.status !== 'ok') emit(`version note  : ${versionAssessed.reason}`);
  } catch (error) {
    emit(`DSH version   : FAIL (${String(error?.message ?? error).slice(0, 100)})`);
  }

  let items = [];
  try {
    const sessions = await withTimeout(15_000, dsh.listSessions());
    items = Array.isArray(sessions) ? sessions : [];
    features.sessionList = true;
    emit(`session/list  : OK (${items.length} sessions, running ${items.filter((item) => item.running === true).length})`);
  } catch (error) {
    features.sessionList = false;
    emit(`session/list  : FAIL (${String(error?.message ?? error).slice(0, 120)})`);
  }

  const probeSession =
    items.find((item) => item.running === true) ??
    [...items].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0];
  if (probeSession) {
    try {
      const projections = await withTimeout(
        10_000,
        dsh.rpc('session/projections', { request: { sessionId: String(probeSession.sessionId) } }),
      );
      const kind = projections?.kind ?? 'unknown';
      const pressure = projections?.values?.contextPressure;
      const model =
        projections?.values?.modelSelection?.next?.model ??
        projections?.values?.modelSelection?.lastUsed?.model ??
        'unknown';
      features.projections = kind === 'sequenced';
      emit(
        `projections   : ${features.projections ? 'OK' : 'PARTIAL'} (kind=${kind}, ` +
          `contextPressure=${pressure ? 'yes' : 'no'}, model=${model})`,
      );
    } catch (error) {
      features.projections = false;
      emit(`projections   : FAIL (${String(error?.message ?? error).slice(0, 120)})`);
    }
  } else {
    features.projections = null;
    emit('projections   : SKIP (no sessions)');
  }

  try {
    const account = await withTimeout(15_000, dsh.fetchAccountParts());
    features.account = true;
    const balance = Array.isArray(account.balance) ? account.balance.length : 0;
    emit(`account       : OK (profile=${account.profile ? 'yes' : 'no'}, wallets=${balance})`);
  } catch (error) {
    features.account = false;
    emit(`account       : FAIL (${String(error?.message ?? error).slice(0, 120)})`);
  }

  features.events = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.stop();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 5_000);
    const stream = new DshEventStream({
      wsBaseUrl: auth.wsBaseUrl,
      cookie: auth.cookie,
      onReady: () => finish(true),
      onWaterfall: () => {},
      onCancel: () => {},
      onEmit: () => {},
      maxAttempts: 1,
      log: () => {},
    });
    stream.start();
  });
  emit(`events stream : ${features.events ? 'OK' : 'UNAVAILABLE'} (approvals/questions ${features.events ? 'live' : 'disabled'})`);

  emit('prompt/cancel : not probed (destructive; covered by integration tests)');
  emit('approval      : not probed (covered by integration tests with an isolated session)');

  const status = computeCompatStatus(versionAssessed.status, features);
  const coreOk =
    versionAssessed.status !== 'unsupported' &&
    features.auth === true &&
    features.sessionList !== false;
  emit(`verdict       : ${status}${coreOk ? '' : ' (core capabilities missing)'}`);
  if (status === 'untested') {
    emit('note          : this DSH version is untested; the bridge will try and degrade per feature');
  } else if (status === 'degraded') {
    emit('note          : one or more features are unavailable; the cockpit will hide/disable them');
  } else if (status === 'unsupported') {
    emit('note          : use a 0.2.x DSH build, or run the bridge in demo mode');
  }
  return { ok: coreOk, exitCode: coreOk ? 0 : 2, status, features, version, lines };
}
