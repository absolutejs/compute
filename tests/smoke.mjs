import { bindTask, createPool } from '@absolutejs/compute';
import { compute } from '@absolutejs/compute/elysia';
import task from './built-task.mjs';
import assert from 'node:assert/strict';
assert.equal(typeof compute, 'function');
const pool = createPool({ metrics: true, maxWorkers: 1, reserveForeground: 1 });
try {
	assert.equal(await bindTask(pool, task).run(21), 42);
	await assert.rejects(pool.run(task, 21, { background: true }), {
		code: 'NO_CAPACITY'
	});
	assert.equal(pool.metrics().timings.foreground.executionSeconds.count, 1);
	assert.equal(pool.metrics().timings.background.outcomes.NO_CAPACITY, 1);
} finally {
	await pool.close();
}
