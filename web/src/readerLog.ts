import { api } from './api';

/** What the reader writes into the on-device log.
 *
 * The log exists because a bug report is otherwise one-way (ADR-1: no
 * telemetry): the reader says "翻页突然卡住了", and by then the WebView that
 * could have answered is gone. The three things a freeze needs are which page
 * the reader was on, which gesture they made, and whether the JS thread was
 * still running — recorded here so the next report has a timeline in it.
 *
 * Fire and forget, like the TTS log: a diagnostic write must never be a reason
 * for the reading to stutter, so a failed call is dropped. */
export function readerLog(
  level: 'debug' | 'info' | 'warn',
  message: string,
  detail: Record<string, unknown> | string = '',
) {
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  void api.logClient(level, 'reader', message, text).catch(() => {});
}

/** Short id for the log: a full uuid in every line is unreadable and, with 900
 *  lines a session, most of the file. */
export function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : '';
}

/** A line that repeats on a timer. It goes to the log file and not to the ring
 *  the 诊断日志 page scrolls, so a heartbeat every fifteen seconds cannot age
 *  out the failure it exists to explain. */
export function readerTrace(message: string, detail: Record<string, unknown> | string = '') {
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  void api.logTrace('reader', message, text).catch(() => {});
}
