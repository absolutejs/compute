import { expect, test } from 'bun:test';
import { createPool, bindTask } from '../src/index';
import { MiB, binaryChannel } from '../src/binary';
import task from './processBytes';
const create = () =>
	createPool({
		isolation: 'process',
		binaryMiB: 4,
		bufferedMiB: 4,
		maxWorkers: 1,
		workerMiB: 64,
		reserveMiB: 96,
		timeoutMs: 5000
	});

test('binary admission, partial views and worker recovery', async () => {
	const pool = create();
	try {
		const run = bindTask(pool, task, { binaryMiB: 3 }).run;
		const input = new Uint8Array(5 * MiB).subarray(3, 3 + 2 * MiB + 7);
		input[MiB] = 31;
		input[2 * MiB] = 61;
		input[input.length - 1] = 77;
		const first = run(input);
		input.fill(8);
		await expect(run(input)).rejects.toMatchObject({ code: 'OVERLOADED' });
		const output = await first;
		expect(output.length).toBe(input.length);
		expect(output[MiB]).toBe(31);
		expect(output[2 * MiB]).toBe(61);
		expect(output.at(-1)).toBe(77);
		expect(output[0]).toBe(0);
		await expect(run(new Uint8Array(3 * MiB + 1))).rejects.toThrow('binaryMiB');
		await expect(run(input, { binaryMiB: 5 })).rejects.toThrow('ceiling');
		await expect(run(new Uint8Array(new SharedArrayBuffer(5)))).rejects.toThrow(
			'private'
		);
		await expect(run(new Uint8Array([1]))).rejects.toThrow('binaryMiB');
		await expect(run(new Uint8Array([2]))).rejects.toMatchObject({
			code: 'EXIT'
		});
		await expect(
			run(new Uint8Array([3]), { timeoutMs: 80 })
		).rejects.toMatchObject({ code: 'TIMEOUT' });
		const controller = new AbortController();
		const abandoned = run(input, { signal: controller.signal });
		controller.abort(new Error('stop'));
		await expect(abandoned).rejects.toThrow('stop');
		expect((await run(input)).length).toBe(input.length);
		expect((await run(new Uint8Array())).length).toBe(0);
	} finally {
		await pool.close();
	}
}, 20000);

test('stream pulls only on demand, splits chunks and cancels upstream', async () => {
	const pool = create();
	let pulls = 0,
		cancelled = false;
	const source = new ReadableStream<Uint8Array>(
		{
			pull(c) {
				pulls++;
				c.enqueue(new Uint8Array([9, 8, 7]));
			},
			cancel() {
				cancelled = true;
			}
		},
		{ highWaterMark: 0 }
	);
	try {
		const reader = pool.stream(task, source, { chunkBytes: 2 }).getReader();
		await Bun.sleep(5);
		expect(pulls).toBe(0);
		expect((await reader.read()).value).toEqual(new Uint8Array([9, 8]));
		expect((await reader.read()).value).toEqual(new Uint8Array([7]));
		expect(pulls).toBe(1);
		await reader.cancel();
		expect(cancelled).toBe(true);
		expect(source.locked).toBe(false);
	} finally {
		await pool.close();
	}
});
test('stream close, abort and upstream failure release locks', async () => {
	const pool = create();
	try {
		const controller = new AbortController();
		const waiting = new ReadableStream<Uint8Array>();
		const read = pool
			.stream(task, waiting, { signal: controller.signal })
			.getReader()
			.read();
		controller.abort(new Error('cancelled'));
		await expect(read).rejects.toThrow('cancelled');
		expect(waiting.locked).toBe(false);
		const bad = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new Uint8Array(MiB + 1));
			}
		});
		await expect(
			pool.stream(task, bad, { binaryMiB: 1 }).getReader().read()
		).rejects.toThrow('binaryMiB');
		expect(bad.locked).toBe(false);
		const failed = new ReadableStream<Uint8Array>({
			pull() {
				throw Error('source failed');
			}
		});
		await expect(pool.stream(task, failed).getReader().read()).rejects.toThrow(
			'source failed'
		);
		expect(failed.locked).toBe(false);
		const idle = new ReadableStream<Uint8Array>();
		const reader = pool.stream(task, idle).getReader();
		await pool.close();
		await expect(reader.read()).rejects.toMatchObject({ code: 'CLOSED' });
		expect(idle.locked).toBe(false);
	} finally {
		await pool.close();
	}
});
test('reject hostile fragment sizes and out-of-order acknowledgements', () => {
	const receiver = binaryChannel(() => {}, 'value');
	expect(() =>
		receiver.receive({
			fragment: 'start',
			job: 1,
			header: { id: 1, binaryMiB: 1 },
			total: 2 * MiB,
			offset: 0
		})
	).toThrow();
	const sender = binaryChannel(() => {}, 'input');
	sender.send({ id: 1, input: new Uint8Array(2 * MiB), binaryMiB: 2 });
	expect(() =>
		sender.receive({ fragment: 'ack', job: 1, offset: 0 })
	).toThrow();
});

test('streams more than the whole-call ceiling in order with one job at a time', async () => {
	const pool = create();
	try {
		let sent = 0;
		const source = new ReadableStream<Uint8Array>(
			{
				pull(c) {
					if (sent === 65) {
						c.close();
						return;
					}
					const bytes = new Uint8Array(MiB);
					bytes[MiB - 1] = sent++;
					c.enqueue(bytes);
				}
			},
			{ highWaterMark: 0 }
		);
		const reader = pool.stream(task, source, { binaryMiB: 1 }).getReader();
		for (let i = 0; i < 65; i++) {
			const part = await reader.read();
			expect(part.value?.at(-1)).toBe(i);
			expect(sent).toBe(i + 1);
		}
		expect((await reader.read()).done).toBe(true);
		expect(source.locked).toBe(false);
	} finally {
		await pool.close();
	}
}, 30000);
test('cancelling a running stream retires the worker and allows another job', async () => {
	const pool = create();
	try {
		const source = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new Uint8Array([3]));
			}
		});
		const reader = pool.stream(task, source).getReader();
		const read = reader.read();
		await Bun.sleep(100);
		await reader.cancel();
		expect((await read).done).toBe(true);
		expect(source.locked).toBe(false);
		expect(await pool.run(task, new Uint8Array([9]))).toEqual(
			new Uint8Array([9])
		);
	} finally {
		await pool.close();
	}
}, 10000);
