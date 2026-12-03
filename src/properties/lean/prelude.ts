import { readFileSync } from 'node:fs';

// Replay archives pin the LF-normalized text, including its trailing newline.
export const prelude = readFileSync(new URL('../../../backends/lean/Prelude.lean', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
