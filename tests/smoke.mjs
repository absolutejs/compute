import { createPool } from '@absolutejs/compute';
import { compute } from '@absolutejs/compute/elysia';
import task from './built-task.mjs';
import assert from 'node:assert/strict';
assert.equal(typeof compute, 'function');
const pool = createPool({ maxWorkers: 1 });
try {
	assert.equal(await pool.run(task, 21), 42);
} finally {
	await pool.close();
}
