import { binaryChannel } from './binary.js';
import { devBinding } from './devNative.js';
import type { createWorkerGroup } from './processLimits.js';
import { liveUsage, procUnits, type Usage } from './processMetrics.js';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

// Match the scheduler's Worker events without creating another scheduler.
// The slot stays occupied until the OS reports exit, including after a kill.
export class ProcessWorker extends EventEmitter {
	stopped = false;
	private readonly channel = binaryChannel(
		(message) => this.child.send(message),
		'input'
	);
	private readonly binding: ReturnType<typeof devBinding>;
	private readonly child: Bun.Subprocess;
	private sample?: Usage & { at: number };
	usage() {
		const usage = liveUsage(this.child.pid);
		if (usage) return { ...usage, ageSeconds: 0 };
		if (!this.sample) return;
		const { rssBytes, cpuSeconds, at } = this.sample;
		return {
			rssBytes,
			cpuSeconds,
			ageSeconds: (performance.now() - at) / 1000
		};
	}
	constructor(
		entry: URL,
		monitor = false,
		group?: ReturnType<typeof createWorkerGroup>
	) {
		const portable = monitor && !procUnits();
		super();
		this.binding = devBinding(entry);
		this.child = Bun.spawn({
			...(group ? { cgroup: group.fd } : {}),
			cmd: [process.execPath, '--no-env-file', fileURLToPath(entry)],
			// A compiled Absolute server can reuse its embedded Bun runtime.
			env: {
				...process.env,
				BUN_BE_BUN: '1',
				ABSOLUTE_COMPUTE_SAMPLE: portable ? '1' : undefined
			},
			stdin: 'ignore',
			stdout: 'inherit',
			stderr: 'inherit',
			serialization: 'advanced',
			ipc: (raw) => {
				const receive = () => {
					if (this.stopped) return;
					let message;
					try {
						message = this.channel.receive(raw);
					} catch (error) {
						this.emit('messageerror', error);
						return;
					}
					if (!message || typeof message !== 'object') return;
					if (portable && 'usage' in message) {
						const usage = message.usage as Usage | undefined;
						if (
							usage &&
							Number.isFinite(usage.cpuSeconds) &&
							usage.cpuSeconds >= 0 &&
							Number.isSafeInteger(usage.rssBytes) &&
							usage.rssBytes > 0
						)
							this.sample = {
								rssBytes: usage.rssBytes,
								cpuSeconds: usage.cpuSeconds,
								at: performance.now()
							};
					}
					this.emit('message', message);
				};
				// On Windows even fragment acknowledgements must leave the IPC callback.
				if (process.platform === 'win32') setImmediate(receive);
				else receive();
			},
			onExit: () => {
				this.channel.clear();
				this.stopped = true;
				this.emit('exit');
			}
		});
		if (group) {
			try {
				group.verify(this.child.pid);
			} catch (error) {
				this.terminate();
				throw error;
			}
		}
	}
	postMessage(message: unknown) {
		if (
			message &&
			typeof message === 'object' &&
			this.binding &&
			'url' in message &&
			typeof message.url === 'string' &&
			'id' in message
		) {
			void this.binding(message.url, this)
				.then((binding) => {
					if (!this.stopped) this.channel.send({ ...message, binding });
				})
				.catch((error) => {
					this.channel.clear();
					if (!this.stopped)
						this.emit('message', {
							id: message.id,
							ok: false,
							name: 'Error',
							message: String(error),
							stack: error?.stack
						});
				});
			return;
		}
		try {
			this.channel.send(message);
		} catch (error) {
			this.channel.clear();
			throw error;
		}
	}
	ref() {
		this.child.ref();
	}
	unref() {
		this.child.unref();
	}
	terminate() {
		this.channel.clear();
		this.stopped = true;
		if (!this.child.killed) this.child.kill('SIGKILL');
	}
}
