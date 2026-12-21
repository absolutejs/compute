// Run only inside the dedicated delegated service in native.yml.
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { createPool } from '../src/index';
import task from './processTask';
const root = '/sys/fs/cgroup';
const membership = readFileSync('/proc/self/cgroup', 'utf8').trim();
const host = join(root, membership.slice(3));
assert.equal(basename(host), 'server');
const parent = dirname(host);
assert.ok(
	Number(readFileSync(join(parent, 'memory.max'), 'utf8')) <= 768 * 1024 ** 2
);
const children = () =>
	readdirSync(parent).filter((n) => n.startsWith('absolute-compute-'));
assert.deepEqual(children(), []);
writeFileSync(join(parent, 'cgroup.subtree_control'), '+cpu +memory +pids', {
	flag: 'r+'
});
const pool = createPool({
	isolation: 'process',
	metrics: true,
	maxWorkers: 1,
	workerMiB: 64,
	reserveMiB: 96,
	processLimits: { parent, memoryMiB: 128, cpuPercent: 50, maxTasks: 48 }
});
const dir = join(parent, children()[0]!);
const read = (key: string) => readFileSync(join(dir, key), 'utf8').trim();
const workerPid = () =>
	read(
		join(readdirSync(dir).find((n) => n.startsWith('worker-'))!, 'cgroup.procs')
	);
const value = new Uint8Array();
try {
	assert.equal(read('cpu.max'), '50000 100000');
	assert.equal(read('memory.max'), String(128 * 1024 ** 2));
	assert.equal(read('memory.swap.max'), '0');
	assert.equal(read('pids.max'), '48');
	const first = await pool.run(task, { value, action: 'busy' });
	assert.equal(workerPid(), String(first.pid));
	assert.match(read('cpu.stat'), /nr_throttled [1-9]/);
	console.log('CPU throttling verified');
	await assert.rejects(pool.run(task, { value, action: 'exceedMemory' }), {
		code: 'EXIT'
	});
	assert.match(read('memory.events'), /oom_kill [1-9]/);
	console.log('Worker memory limit verified with a kernel OOM event');
	const second = await pool.run(task, { value });
	assert.notEqual(first.pid, second.pid);
	assert.equal(workerPid(), String(second.pid));
	assert.equal(pool.metrics().processes?.[0]?.restarts, 1);
	const stats = pool.metrics().processGroup!;
	assert.equal(stats.oomKills, 1);
	assert.ok(stats.throttledPeriods! > 0);
	assert.ok(stats.memoryBytes! > 0 && stats.memoryBytes! <= 128 * 1024 ** 2);
	assert.ok(stats.tasks! >= 1 && stats.tasks! <= 48);
	assert.equal(stats.taskRejections, 0);
	assert.equal(readFileSync('/proc/self/cgroup', 'utf8').trim(), membership);
	console.log(
		'Replacement joined the same worker group, server stayed outside'
	);
} finally {
	await Promise.all([pool.close(), pool.close()]);
}
assert.equal(existsSync(dir), false);
assert.equal(pool.metrics().processGroup?.oomKills, 1);
console.log('Worker group removed');
// A retiring worker must take its descendants with it, never a sibling.
const pair = createPool({
	isolation: 'process',
	maxWorkers: 2,
	workerMiB: 64,
	reserveMiB: 96,
	processLimits: { parent, memoryMiB: 224, maxTasks: 72 }
});
const gone = (pid: number) =>
	assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
let last: number;
try {
	const helper = await pair.run(
		task,
		{ value, action: 'helper' },
		{ affinity: 0 }
	);
	const timeout = assert.rejects(
		pair.run(task, { value, action: 'hang' }, { timeoutMs: 150 }),
		{ code: 'TIMEOUT' }
	);
	const busy = pair.run(task, { value, action: 'delay' });
	await Promise.all([timeout, busy]);
	await pair.run(task, { value });
	gone(helper.pid);
	last = (await pair.run(task, { value, action: 'helper' })).pid;
} finally {
	await pair.close();
}
gone(last);
assert.deepEqual(children(), []);
console.log('Private worker descendants reaped on timeout and close');
