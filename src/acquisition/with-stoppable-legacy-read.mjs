import { addAbortListener } from 'node:events';
import { makeBytePacer } from '../identity/read-pacer.mjs';

const stopping = { state: 'held', reason: 'service_stopping' };

// Interruption only abandons the read at a chunk boundary. The caller still
// waits for open files, interrupted private copies and journal writes to settle.
export async function withStoppableLegacyRead(readPacer, signal, read) {
  if (!signal) return read(readPacer);
  if (signal.aborted) return stopping;
  const pacer = readPacer ?? makeBytePacer({ bytesPerSecond: 16 * 1024 ** 2 });
  let interrupted = false;
  const result = await read({ afterBytes: async count => {
    let listener;
    try {
      signal.throwIfAborted();
      const aborted = new Promise((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      });
      await Promise.race([pacer.afterBytes(count), aborted]);
      signal.throwIfAborted();
    } catch (error) {
      interrupted ||= signal.aborted;
      throw error;
    } finally { listener?.[Symbol.dispose](); }
  } });
  return interrupted && result?.state === 'held' ? stopping : result;
}
