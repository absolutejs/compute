import { defineTask } from '../src/index';
export default defineTask(import.meta.url, (input: number) => {
	if (input < 0) throw new Error('PRIVATE'.repeat(-input));
	return { label: 'z'.repeat(input), value: NaN };
});
