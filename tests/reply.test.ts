import { test, expect } from 'bun:test';
import { createPool } from '../src/index';
import task from './replyTask';
for (const isolation of ['thread', 'process'] as const)
	test(isolation + ' bounds before transport and recovers', async () => {
		const options = { isolation, maxWorkers: 1, workerMiB: 64, reserveMiB: 96 };
		const pool = createPool(options);
		try {
			await expect(pool.run(task, 5 * 1024 ** 2)).rejects.toThrow(
				'maxReplyBytes'
			);
			await expect(pool.run(task, -20000)).rejects.toThrow(
				'Compute task failed'
			);
			expect((await pool.run(task, 10)).value).toBeNaN();
		} finally {
			await pool.close();
		}
		const limited = createPool({
			...options,
			maxReplyBytes: 100,
			sanitizeErrors: true
		});
		try {
			await expect(limited.run(task, 128)).rejects.toThrow('maxReplyBytes');
			await expect(limited.run(task, -1)).rejects.toThrow(
				'Compute task failed'
			);
			expect((await limited.run(task, 1)).label).toBe('z');
		} finally {
			await limited.close();
		}
	});
test('invalid structured reply limit fails closed', () => {
	for (const maxReplyBytes of [0, 1.1, 65 * 1024 ** 2])
		expect(() => createPool({ maxReplyBytes })).toThrow('maxReplyBytes');
});
