/**
 * Turn pairing for the headset conversation pager.
 *
 * DSH's `turnOutline` projection only carries a short (120-char) assistant
 * summary, so full previous answers must come from `session/page` events.
 * A page can start/end mid-turn; the engine keeps the raw records and re-parses
 * them whenever older pages are prepended, so split turns are reassembled.
 */

/** @param {unknown} content @returns {string} */
function textContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/** Strip harness-appended request metadata (e.g. "Time sampled while preparing turn …"). */
function cleanPrompt(text) {
  return String(text ?? '')
    .replace(/\n?Time sampled while preparing turn[\s\S]*$/, '')
    .trim();
}

/**
 * @param {Array<{event?:object}>} records ascending by seq
 * @returns {{turns:Array<{turn:number,prompt:string,response:string,at:number}>, openTurn:boolean}}
 */
export function parseTurns(records) {
  const turns = [];
  let current = null;
  for (const record of records) {
    const event = record?.event;
    if (!event || typeof event.type !== 'string') continue;
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      current = {
        turn: Number(data.turn) || turns.length + 1,
        promptParts: [],
        response: '',
        at: Number(event.time) || 0,
      };
      continue;
    }
    if (!current) continue;
    if (event.type === 'user/message') {
      const text = cleanPrompt(textContent(data.content));
      if (text) current.promptParts.push(text);
    } else if (event.type === 'assistant/message') {
      const text = textContent(data.message?.content);
      // The last assistant text in a turn is the final answer; tool-call-only
      // messages leave the previous text in place.
      if (text) current.response = text;
    } else if (event.type === 'turn/end') {
      const prompt = current.promptParts.join('\n').trim();
      if (prompt || current.response) {
        turns.push({
          turn: current.turn,
          prompt,
          response: current.response,
          at: current.at,
        });
      }
      current = null;
    }
  }
  return { turns, openTurn: current !== null };
}
