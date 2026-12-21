// Agent CLIs write ANSI escape sequences (colours, cursor moves, OSC titles).
// We render plain text, so strip them rather than show raw "\x1b[32m" noise.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(input: string): string {
  return input
    .replace(ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/[^\n]*\r(?!\n)/g, '');
}
