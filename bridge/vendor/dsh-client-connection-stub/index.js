/*
 * The published ds-harness-remote bundle imports the DSH-internal
 * @deepseek-ai/dsh-client-connection package only for its Cordis plugin
 * entry. Agent Cockpit uses the package's ClientModeRuntime directly and
 * never calls its Cordis plugin apply(), so this small stub satisfies the
 * module import without pulling the DSH desktop runtime into the bridge.
 */
export const Connection = class {};
export const connect = async () => {
  throw new Error('dsh-client-connection stub: not available outside DSH');
};
