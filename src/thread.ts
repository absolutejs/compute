import { parentPort } from 'node:worker_threads';

const port = parentPort!;
port.on('message', async ({ id, url, input }) => {
	try {
		const task = (await import(url)).default;
		if (task?.url !== url || typeof task.execute !== 'function')
			throw new TypeError(
				'Default-export one defineTask(import.meta.url, handler) per module'
			);
		const value = await task.execute(input);
		port.postMessage({ id, ok: true, value });
	} catch (error) {
		const e = error instanceof Error ? error : new Error(String(error));
		port.postMessage({
			id,
			ok: false,
			message: e.message,
			name: e.name,
			stack: e.stack
		});
	}
});
