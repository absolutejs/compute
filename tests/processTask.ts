import { defineTask, processOnly } from '../src/index';
export default defineTask(
	import.meta.url,
	processOnly(
		async (input: {
			value: Uint8Array;
			action?: 'exit' | 'hang' | 'throw';
		}) => {
			if (input.action === 'exit') process.exit(23);
			if (input.action === 'hang') await Bun.sleep(30000);
			if (input.action === 'throw') throw new RangeError('invalid value');
			return { value: input.value, pid: process.pid };
		}
	)
);
