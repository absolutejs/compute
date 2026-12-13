import { test, expect, expectTypeOf } from 'bun:test';
import { Elysia, t } from 'elysia';
import { treaty } from '@elysia/eden';
import {
	defineJobs,
	createJobRegistry,
	runHandlerOnce,
	t as schema
} from '@absolutejs/queue';
import { compute } from '../src/elysia';
import { createPool } from '../src/index';
import task from './task';
test('Eden preserves input and output across a worker', async () => {
	const app = new Elysia()
		.use(compute({ maxWorkers: 1 }))
		.post(
			'/double',
			{ body: t.Object({ n: t.Number() }) },
			({ compute, body }) => compute.run(task, body)
		);
	try {
		app.listen({ port: 0, hostname: '127.0.0.1' });
		const client = treaty(app);
		const result = await client.double.post({ n: 21 });
		expectTypeOf(result.data).toEqualTypeOf<{ answer: number } | null>();
		expect(result.data).toEqual({ answer: 42 });
	} finally {
		await app.stop();
	}
});
test('Queue registry forwards job context signal', async () => {
	const pool = createPool({ maxWorkers: 1 });
	let answer = 0;
	const jobs = defineJobs({ double: schema.Object({ n: schema.Number() }) });
	const registry = createJobRegistry(jobs).on(
		'double',
		async (payload, { signal }) => {
			answer = (await pool.run(task, payload, { signal })).answer;
		}
	);
	try {
		await runHandlerOnce(registry, 'double', { n: 5 });
		expect(answer).toBe(10);
	} finally {
		await pool.close();
	}
});
