import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// tsc leaves outputs for deleted source modules in place. Start each package build
// with a clean generated directory, resolved relative to this script even under npm --prefix.
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
rmSync(dist, { recursive: true, force: true });
