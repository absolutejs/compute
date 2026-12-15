import { binaryBudget, checkBytes, MiB } from './binary.js';
import type { RunOptions } from './index.js';

export function byteStream(
	source: ReadableStream<Uint8Array>,
	execute: (data: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>,
	opts: RunOptions & { chunkBytes?: number },
	closed: AbortSignal
) {
	const max = binaryBudget(opts.binaryMiB ?? 1);
	const step = opts.chunkBytes ?? Math.min(MiB, max);
	if (!Number.isInteger(step) || step <= 0 || step > max)
		throw new RangeError('chunkBytes must fit binaryMiB');
	const local = new AbortController();
	const signal = AbortSignal.any([
		closed,
		local.signal,
		...(opts.signal ? [opts.signal] : [])
	]);
	signal.throwIfAborted();
	const reader = source.getReader();
	let pending: Uint8Array | undefined;
	let controller: ReadableStreamDefaultController<Uint8Array>;
	let finished = false;
	function finish() {
		finished = true;
		pending = undefined;
		signal.removeEventListener('abort', abort);
		reader.releaseLock();
	}
	function stop(reason: unknown) {
		if (finished) return;
		const cancelled = reader.cancel(reason);
		finish();
		local.abort(reason);
		return cancelled;
	}
	function abort() {
		controller.error(signal.reason);
		void stop(signal.reason)?.catch(() => {});
	}
	return new ReadableStream<Uint8Array>(
		{
			start(c) {
				controller = c;
				signal.addEventListener('abort', abort, { once: true });
			},
			async pull(c) {
				try {
					while (!pending?.length) {
						const item = await reader.read();
						if (finished) return;
						if (item.done) {
							finish();
							c.close();
							return;
						}
						checkBytes(item.value, max);
						pending =
							item.value.buffer.byteLength > max
								? new Uint8Array(item.value)
								: item.value;
					}
					const bytes = pending.subarray(0, step);
					pending = pending.length > step ? pending.subarray(step) : undefined;
					const result = await execute(bytes, signal);
					if (!finished) c.enqueue(result);
				} catch (error) {
					if (!finished) {
						c.error(error);
						void stop(error)?.catch(() => {});
					}
				}
			},
			cancel: stop
		},
		{ highWaterMark: 0 }
	);
}
