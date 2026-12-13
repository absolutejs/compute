import { pbkdf2Sync } from 'node:crypto';
import { defineTask } from '../src/index';
export default defineTask(import.meta.url, (id: string) =>
	pbkdf2Sync(id, 'benchmark', 80000, 32, 'sha256').toString('hex')
);
