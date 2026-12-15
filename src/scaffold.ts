import { readFileSync } from 'node:fs';
export const rust = readFileSync(
	new URL('../rust/bridge.rs', import.meta.url),
	'utf8'
);
