import { defineTask } from '../src/index';
export default defineTask(import.meta.url, async (bytes: Uint8Array) => {
	if (bytes[0] === 1) return new Uint8Array(4 * 1024 ** 2);
	if (bytes[0] === 2) process.exit(1);
	if (bytes[0] === 3) await Bun.sleep(30000);
	return bytes;
});
