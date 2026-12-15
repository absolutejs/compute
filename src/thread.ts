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
		await send({ id, ok: true, value, executionMs });
	} catch (error) {
		const e = error instanceof Error ? error : new Error(String(error));
		send({
			id,
			ok: false,
			executionMs,
			message: e.message,
			name: e.name,
			stack: e.stack
		});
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
