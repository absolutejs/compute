import { serialize } from 'bun:jsc';
import { inheritedSlot } from './shared.js';
import { binaryChannel, binaryKey } from './binary.js';
import { parentPort } from 'node:worker_threads';

const slot = parentPort ? undefined : inheritedSlot();
const channel = binaryChannel(
	(message) => {
		process.send!(message as object);
	},
	'value',
	slot
);
type Request = {
	maxReplyBytes: number;
	sanitizeErrors: boolean;
	binaryMiB?: number;
	id: number;
	url: string;
	input: unknown;
	measure?: boolean;
	binding?: { task: string; path: string };
};
const sample = !parentPort && process.env.ABSOLUTE_COMPUTE_SAMPLE === '1';
function send(reply: object) {
	if (sample) {
		try {
			const cpu = process.cpuUsage();
			Object.assign(reply, {
				usage: {
					cpuSeconds: (cpu.user + cpu.system) / 1e6,
					rssBytes: process.memoryUsage().rss
				}
			});
		} catch {
			/* Diagnostics cannot turn a successful reply into a retry. */
		}
	}
	if (parentPort) parentPort.postMessage(reply);
	else return channel.send(reply);
}
async function execute({
	id,
	url,
	input,
	measure,
	binding,
	maxReplyBytes,
	sanitizeErrors,
	binaryMiB
}: Request) {
	let executionMs: number | undefined;
	try {
		if (binding)
			Reflect.set(
				globalThis,
				Symbol.for('absolutejs.compute.binding'),
				binding
			);
		const task = (await import(url)).default;
		if (task?.url !== url || typeof task.execute !== 'function')
			throw new TypeError(
				'Default-export one defineTask(import.meta.url, handler) per module'
			);
		const started = measure ? performance.now() : 0;
		let value;
		try {
			if (binaryMiB) Reflect.set(globalThis, binaryKey, binaryMiB);
			value = await task.execute(input);
		} finally {
			if (binaryMiB) Reflect.deleteProperty(globalThis, binaryKey);
			if (measure) executionMs = performance.now() - started;
		}
		if (binaryMiB === undefined) {
			// Send the checked representation itself. A second walk could read different getters.
			const bytes = serialize(value, { binaryType: 'nodebuffer' });
			if (bytes.byteLength > maxReplyBytes) {
				await send({
					id,
					ok: false,
					executionMs,
					name: 'RangeError',
					message: 'Compute reply exceeds maxReplyBytes'
				});
				return;
			}
			value = new Uint8Array(bytes);
		}
		await send({ id, ok: true, value, executionMs });
	} catch (error) {
		let details = {
			name: 'Error',
			message: 'Compute task failed',
			stack: undefined as string | undefined
		};
		if (!sanitizeErrors) {
			try {
				const e = error instanceof Error ? error : new Error(String(error));
				const { name, message, stack } = e;
				if (
					typeof name === 'string' &&
					typeof message === 'string' &&
					(stack === undefined || typeof stack === 'string') &&
					Buffer.byteLength(name) +
						Buffer.byteLength(message) +
						Buffer.byteLength(stack ?? '') <=
						Math.min(maxReplyBytes, 8192)
				)
					details = { name, message, stack };
			} catch {
				/* Unreadable error fields never cross the worker boundary. */
			}
		}
		await send({ id, ok: false, executionMs, ...details });
	} finally {
		if (binding)
			Reflect.deleteProperty(
				globalThis,
				Symbol.for('absolutejs.compute.binding')
			);
	}
}
if (parentPort) parentPort.on('message', execute);
else if (process.send) {
	delete process.env.BUN_BE_BUN;
	delete process.env.ABSOLUTE_COMPUTE_SAMPLE;
	Reflect.set(globalThis, Symbol.for('absolutejs.compute.child'), process.pid);
	process.once('disconnect', () => process.exit(0));
	process.on('message', (raw) => {
		const receive = async () => {
			let request;
			try {
				request = await channel.receive(raw);
			} catch {
				process.exit(1);
			}
			if (request) void execute(request as Request);
		};
		if (process.platform === 'win32') setImmediate(receive);
		else receive();
	});
	send({ type: 'ready', shared: !!slot });
} else throw new Error('Missing Compute IPC channel');
