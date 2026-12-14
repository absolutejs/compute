import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPool, defineTask } from '../src';

test('reload preserves active work, refreshes queued imports, and unregisters at close', async () => {
	const key = Symbol.for('absolutejs.compute.reload');
	const hooks = new Set<() => void>();
	const original = Reflect.get(globalThis, key);
	const dir = await mkdtemp(join(tmpdir(), 'compute-reload-'));
	const file = join(dir, 'calc.ts');
	const helper = join(dir, 'helper.ts');
	const started = join(dir, 'running');
	Reflect.set(globalThis, key, hooks);
	const pool = createPool({ maxWorkers: 1, maxPending: 3 });
	try {
		await writeFile(helper, 'export const value=1');
		await writeFile(
			file,
			`import {value} from './helper'; export default {url:import.meta.url,async execute(wait){ if(wait){await Bun.write(${JSON.stringify(started)}, 'ready'); while(!await Bun.file(${JSON.stringify(join(dir, 'release'))}).exists()) await Bun.sleep(2)} return value }}`
		);
		const task = defineTask(
			pathToFileURL(file).href + '?absolute-hot=1',
			(_wait: boolean) => 0
		);
		const active = pool.run(task, true);
		const deadline = Date.now() + 3000;
		while (!(await Bun.file(started).exists())) {
			if (Date.now() >= deadline) throw Error('worker failed to start');
			await Bun.sleep(2);
		}
		const queued = pool.run(task, false);
		await writeFile(helper, 'export const value=22');
		expect(hooks.size).toBe(1);
		for (const hook of hooks) {
			hook();
			hook();
		}
		expect(pool.stats()).toMatchObject({ workers: 1, active: 1, pending: 1 });
		await Bun.write(join(dir, 'release'), 'ok');
		expect(await active).toBe(1);
		expect(await queued).toBe(22);
		await writeFile(helper, 'export const value=333');
		for (const hook of hooks) hook();
		expect(await pool.run(task, false)).toBe(333);
	} finally {
		await pool.close();
		if (original === undefined) Reflect.deleteProperty(globalThis, key);
		else Reflect.set(globalThis, key, original);
		await rm(dir, { recursive: true, force: true });
	}
	expect(hooks.size).toBe(0);
});
