import { parentPort } from 'node:worker_threads';

type Request = {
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
	else process.send!(reply);
}
async function execute({ id, url, input, measure, binding }: Request) {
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
			value = await task.execute(input);
		} finally {
			if (measure) executionMs = performance.now() - started;
		}
		send({ id, ok: true, value, executionMs });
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
	process.on('message', execute);
	send({ type: 'ready' });
} else throw new Error('Missing Compute IPC channel');
