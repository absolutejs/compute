import { generatedTask, planBinding } from './bindings.js';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventEmitter } from 'node:events';
import { filename, hostTarget, verifyNativeLibrary } from './native.js';
import { rustBuild, rustInputs, rustTaskSource, cargoRoot } from './rust.js';

type Refresh = () => void;
const tasks = new Map<string, ReturnType<typeof watchTask>>();
const pools = new WeakMap<
	URL,
	(url: string) => ReturnType<typeof watchTask> | undefined
>();
let builds = Promise.resolve();

export function registerDevPool(entry: URL, refresh: Refresh) {
	const subscriptions = new Map<string, ReturnType<typeof watchTask>>();
	pools.set(entry, (url) => {
		if (!subscriptions.has(url)) {
			const task = tasks.get(url) ?? discover(url);
			if (!task) return;
			task.listeners.add(refresh);
			subscriptions.set(url, task);
		}
		return subscriptions.get(url);
	});
	return {
		close() {
			if (!pools.delete(entry)) return;
			for (const [url, task] of subscriptions) {
				if (!task.listeners.delete(refresh) || task.listeners.size) continue;
				tasks.delete(url);
				task.stop();
			}
			subscriptions.clear();
		}
	};
}

// Look up the current generation at dispatch, after admission and FIFO waiting.
export function devBinding(entry: URL) {
	const lookup = pools.get(entry);
	if (lookup)
		return async (url: string, worker: EventEmitter & { stopped: boolean }) =>
			lookup(url)?.acquire(worker);
}

function discover(url: string) {
	if (!url.startsWith('file:') || !url.endsWith('.ts')) return;
	const task = fileURLToPath(url);
	const source = rustTaskSource(task);
	if (!source) return;
	const scan = new Bun.Transpiler({ loader: 'ts' }).scan(
		readFileSync(task, 'utf8')
	);
	if (!scan.imports.some((i) => i.path === '@absolutejs/compute/native'))
		return;
	const watcher = watchTask(url, task, source);
	tasks.set(url, watcher);
	return watcher;
}

function fileStamp(path: string) {
	try {
		const stat = lstatSync(path, { bigint: true });
		return [stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join('/');
	} catch {
		return '';
	}
}

// A process may keep its DLL mapped until exit, long after its last reply.
// Hold one reference for the watcher and one for each worker that used it.
function generation() {
	const dir = mkdtempSync(join(tmpdir(), 'absolute-rust-dev-'));
	const workers = new WeakSet<EventEmitter>();
	let refs = 1;
	function cleanup() {
		try {
			rmSync(dir, {
				recursive: true,
				force: true,
				maxRetries: 3,
				retryDelay: 25
			});
		} catch (error) {
			console.warn('[compute] Could not remove', dir, error);
		}
	}
	process.once('exit', cleanup);
	function release() {
		if (--refs) return;
		process.off('exit', cleanup);
		cleanup();
	}
	return {
		dir,
		release,
		pin(worker: EventEmitter & { stopped: boolean }) {
			if (workers.has(worker)) return;
			workers.add(worker);
			refs++;
			worker.once('exit', release);
		}
	};
}

// Workspace members share one Cargo target directory until the last
// watcher has finished its final build. Each loaded DLL remains private.
const caches = new Map<
	string,
	{ generation: ReturnType<typeof generation>; refs: number }
>();
function acquireCache(root: string) {
	const entry = caches.get(root) ?? { generation: generation(), refs: 0 };
	caches.set(root, entry);
	entry.refs++;
	return {
		dir: entry.generation.dir,
		release() {
			if (--entry.refs) return;
			caches.delete(root);
			entry.generation.release();
		}
	};
}
function watchTask(url: string, task: string, source: string) {
	const cargo = cargoRoot(source);
	let cache: ReturnType<typeof acquireCache> | undefined;
	const inputStamp = () => {
		try {
			return JSON.stringify(
				[...rustInputs(source), task].map((path) => [path, fileStamp(path)])
			);
		} catch {
			return 'missing';
		}
	};
	const listeners = new Set<Refresh>();
	let current:
		| { library: ReturnType<typeof generation>; path: string; hash: string }
		| undefined;
	let failure: unknown;
	let pending: Promise<void> | undefined;
	let child: Bun.Subprocess | undefined;
	let stopped = false;
	function digest() {
		try {
			if (lstatSync(source).isFile() && lstatSync(task).isFile()) {
				const hash = new Bun.CryptoHasher('sha256');
				for (const path of [...rustInputs(source), task]) {
					hash.update(JSON.stringify(path));
					hash.update(Bun.SHA256.hash(readFileSync(path), 'hex'));
				}
				return hash.digest('hex');
			}
		} catch {}
		return 'missing';
	}
	async function run(cmd: string[]) {
		child = Bun.spawn(cmd, {
			stdin: 'ignore',
			stdout: 'inherit',
			stderr: 'inherit',
			timeout: cmd[0] === 'cargo' ? 300000 : 60000
		});
		const code = await child.exited;
		child = undefined;
		if (code !== 0)
			throw Error(
				cmd[0] === 'rustc' || cmd[0] === 'cargo'
					? 'Rust build failed'
					: 'Native binding check failed'
			);
	}
	let attempted = '';
	async function build() {
		if (stopped) return;
		const before = inputStamp();
		let hash = (attempted = digest());
		function obsolete() {
			if (stopped) return true;
			// Even a save followed by an undo can race rustc opening the file.
			if (before !== inputStamp()) {
				attempted = '';
				return true;
			}
			return hash !== digest();
		}
		if (hash === current?.hash) return;
		let candidate: ReturnType<typeof generation> | undefined;
		try {
			if (hash === 'missing') throw Error('Missing Rust source');
			const target = hostTarget();
			candidate = generation();
			const path = join(candidate.dir, filename(target));
			if (cargo) cache ??= acquireCache(cargo);
			const plan = rustBuild(source, target, path, cache?.dir);
			await run(plan.cmd);
			plan.finish?.();
			if (obsolete()) return;
			verifyNativeLibrary(path, target);
			// Import only in a throwaway process. Never load FFI in the dev server.
			const binding = generatedTask(task)
				? planBinding(task, readFileSync(path))
				: undefined;
			if (binding) {
				await run([
					process.execPath,
					'--no-env-file',
					'-e',
					"import {dlopen} from 'bun:ffi';dlopen(" +
						JSON.stringify(path) +
						',' +
						JSON.stringify(binding.spec) +
						').close()'
				]);
			} else if (
				new Bun.Transpiler({ loader: 'ts' })
					.scan(readFileSync(task, 'utf8'))
					.exports.includes('checkNativeBinding')
			) {
				await run([
					process.execPath,
					'--no-env-file',
					'-e',
					"globalThis[Symbol.for('absolutejs.compute.child')]=process.pid;globalThis[Symbol.for('absolutejs.compute.binding')]=" +
						JSON.stringify({ task, path }) +
						';await (await import(' +
						JSON.stringify(url) +
						')).checkNativeBinding()'
				]);
			}
			if (obsolete()) return;
			if (binding) {
				binding.write();
				hash = attempted = digest();
			}
			const previous = current;
			current = { library: candidate, path, hash };
			candidate = undefined;
			if (previous) {
				for (const refresh of listeners) refresh();
				previous.library.release();
			}
			console.info(
				'[compute] Rust ' + (previous ? 'reloaded ' : 'ready ') + source
			);
		} catch (error) {
			if (obsolete()) return;
			const reason = error instanceof Error ? error.message : String(error);
			failure = new Error(
				reason.includes(source) ? reason : reason + ' for ' + source
			);
			console.error(
				'[compute]',
				String(failure),
				current ? 'Keeping previous build.' : ''
			);
		} finally {
			candidate?.release();
		}
	}
	// One rustc at a time across pools. Sample again after the build so edits
	// during compilation cannot publish stale code or accumulate queued builds.
	function schedule() {
		if (pending || stopped) return;
		pending = builds = builds.then(build).finally(() => {
			pending = undefined;
			if (!stopped && attempted !== digest()) schedule();
		});
	}
	schedule();
	let stamp = '';
	let changed = false;
	const timer = setInterval(
		() => {
			const next = inputStamp();
			if (next !== stamp) {
				stamp = next;
				changed = true;
			} else if (changed) {
				changed = false;
				if (!pending && attempted !== digest()) schedule();
			}
		},
		cargo ? 350 : 120
	);
	timer.unref();
	return {
		listeners,
		async acquire(worker: EventEmitter & { stopped: boolean }) {
			while (!current && pending && !stopped) await pending;
			if (stopped || !current) throw failure ?? Error('Native task stopped');
			if (worker.stopped) throw Error('Worker stopped');
			current.library.pin(worker);
			return { task, path: current.path };
		},
		stop() {
			stopped = true;
			clearInterval(timer);
			child?.kill();
			if (cache) {
				const held = cache;
				if (pending) void pending.then(() => held.release());
				else held.release();
			}
			current?.library.release();
		}
	};
}
