import { test, expect, expectTypeOf } from 'bun:test';
import { Elysia, t } from 'elysia';
import { treaty } from '@elysia/eden';
import {
	createJobRegistry,
	defineJobs,
	runHandlerOnce,
	t as schema
} from '@absolutejs/queue';
import { bindTask, createPool, type TaskTiming } from '../src';
import task from './task';

const jobs = defineJobs({ double: schema.Object({ n: schema.Number() }) });

test('HTTP and Queue share a bound task and one worker with inferred types', async () => {
	const timings: TaskTiming[] = [];
	const pool = createPool({
		maxWorkers: 1,
		onTiming(event) {
			timings.push(event);
		}
	});
	const double = bindTask(pool, task, { taskName: 'double' });
	const app = new Elysia().post(
		'/double',
		{ body: t.Object({ n: t.Number() }) },
		({ body, request }) => double.run(body, { signal: request.signal })
	);
	const registry = createJobRegistry(jobs).on(
		'double',
		double.handler((result, context, input) => {
			expectTypeOf(result).toEqualTypeOf<{ answer: number }>();
			expect(context.kind).toBe('double');
			expect(result.answer).toBe(input.n * 2);
		})
	);
	try {
		app.listen({ port: 0, hostname: '127.0.0.1' });
		const client = treaty(app);
		const [reply] = await Promise.all([
			client.double.post({ n: 21 }),
			runHandlerOnce(registry, 'double', { n: 12 })
		]);
		expectTypeOf(reply.data).toEqualTypeOf<{ answer: number } | null>();
		expect(reply.data).toEqual({ answer: 42 });
		expect(timings.map((t) => t.taskName)).toEqual(['double', 'double']);
		expect(pool.stats().workers).toBe(1);
		if (false) {
			// @ts-expect-error incompatible task input
			await double.run({ n: '12' });
			createJobRegistry(defineJobs({ bad: schema.String() })).on(
				'bad',
				// @ts-expect-error incompatible Queue payload
				double.handler(() => {})
			);
		}
	} finally {
		await app.stop();
		await pool.close();
	}
	await expect(double.run({ n: 2 })).rejects.toMatchObject({ code: 'CLOSED' });
});

test('the binding honors deadlines and cancellation, and propagates failed writes', async () => {
	const pool = createPool({ maxWorkers: 1 });
	const double = bindTask(pool, task, { timeoutMs: 5 });
	let writes = 0;
	const handler = double.handler(() => {
		writes++;
	});
	try {
		expect(
			await handler(
				{ n: 1, wait: 500 },
				{ signal: new AbortController().signal }
			).catch((e) => e)
		).toMatchObject({ code: 'TIMEOUT' });
		const reason = new Error('claim expired');
		expect(
			await handler({ n: 1 }, { signal: AbortSignal.abort(reason) }).catch(
				(e) => e
			)
		).toBe(reason);
		expect(writes).toBe(0);
		expect(await double.run({ n: 5 }, { timeoutMs: 3000 })).toEqual({
			answer: 10
		});
		const registry = createJobRegistry(jobs).on(
			'double',
			bindTask(pool, task).handler(async () => {
				throw new Error('write failed');
			})
		);
		expect(
			await runHandlerOnce(registry, 'double', { n: 2 }).catch((e) => e.message)
		).toBe('write failed');
	} finally {
		await pool.close();
	}
});
