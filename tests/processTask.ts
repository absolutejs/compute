import { defineTask, processOnly } from '../src/index';
export default defineTask(
	import.meta.url,
	processOnly(
		async (input: {
			value: Uint8Array;
			action?:
				| 'exit'
				| 'hang'
				| 'throw'
				| 'busy'
				| 'exceedMemory'
				| 'helper'
				| 'delay';
		}) => {
			// A single bounded allocation in the delegated 128 MiB integration group.
			if (input.action === 'exceedMemory')
				new Uint8Array(144 * 1024 ** 2).fill(1);
			if (input.action === 'busy') {
				const until = performance.now() + 300;
				while (performance.now() < until) {}
			}
			if (input.action === 'helper') {
				const child = Bun.spawn(['/bin/sleep', '15']);
				child.unref();
				return { pid: child.pid, value: input.value };
			}
			if (input.action === 'delay') await Bun.sleep(400);
			if (input.action === 'exit') process.exit(23);
			if (input.action === 'hang') await Bun.sleep(30000);
			if (input.action === 'throw') throw new RangeError('invalid value');
			return { value: input.value, pid: process.pid };
		}
	)
);
