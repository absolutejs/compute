import { pbkdf2Sync } from 'node:crypto';
import { defineTask } from '../../src';

// Fixed inputs make every HTTP response and background chunk verifiable.
export default defineTask(import.meta.url, (iterations: number) =>
	pbkdf2Sync('sample', 'compute', iterations, 32, 'sha256').toString('hex')
);
