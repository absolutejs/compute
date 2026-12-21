import { replyError } from './replyError.js';
import { sharedSlot } from './shared.js';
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
	private readonly channel: ReturnType<typeof binaryChannel>;
	private readonly shared?: ReturnType<typeof sharedSlot>;
	private readonly binding: ReturnType<typeof devBinding>;
	private readonly child: Bun.Subprocess;
	private sample?: Usage & { at: number };
	sharedStats() {
		return this.shared?.enabled ? this.shared.stats() : undefined;
	}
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
		group?: ReturnType<typeof createWorkerGroup>,
		useShared = false
	) {
		const portable = monitor && !procUnits();
		super();
		this.binding = devBinding(entry);
		const slot = useShared ? sharedSlot() : undefined;
		this.shared = slot;
		this.channel = binaryChannel(
			(message) => {
				this.child.send(message);
			},
			'input',
			slot
		);
		let leaf: ReturnType<NonNullable<typeof group>['worker']> | undefined;
		try {
			leaf = group?.worker();
			this.child = Bun.spawn({
				...(leaf ? { cgroup: leaf.fd } : {}),
				cmd: [process.execPath, '--no-env-file', fileURLToPath(entry)],
				// A compiled Absolute server can reuse its embedded Bun runtime.
				env: {
					...process.env,
					BUN_BE_BUN: '1',
					ABSOLUTE_COMPUTE_SHM: slot ? '1' : undefined,
					ABSOLUTE_COMPUTE_SAMPLE: portable ? '1' : undefined
				},
				stdio: slot
					? ['ignore', 'inherit', 'inherit', slot.fd]
					: ['ignore', 'inherit', 'inherit'],
				serialization: 'advanced',
				ipc: (raw) => {
					const receive = async () => {
						if (this.stopped) return;
						let message;
						try {
							message = this.channel.receive(raw);
							if (message instanceof Promise) message = await message;
							if (this.stopped) return;
						} catch (error) {
							if (!this.stopped) this.emit('messageerror', error);
							return;
						}
						if (!message || typeof message !== 'object') return;
						if (
							slot &&
							'type' in message &&
							message.type === 'ready' &&
							(!('shared' in message) || message.shared !== true)
						) {
							slot.enabled = false;
							slot.close();
						}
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
					slot?.close();
					this.channel.clear();
					this.stopped = true;
					if (leaf) void leaf.release().then(() => this.emit('exit'));
					else this.emit('exit');
				}
			});
		} catch (error) {
			slot?.close();
			void leaf?.release();
			throw error;
		}
		if (leaf) {
			try {
				leaf.verify(this.child.pid);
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
					if (!this.stopped) return this.channel.send({ ...message, binding });
				})
				.catch((error) => {
					this.channel.clear();
					if (!this.stopped)
						this.emit('message', {
							id: message.id,
							ok: false,
							...replyError(error, {
								maxReplyBytes:
									'maxReplyBytes' in message &&
									typeof message.maxReplyBytes === 'number'
										? message.maxReplyBytes
										: 8192,
								sanitizeErrors:
									'sanitizeErrors' in message && message.sanitizeErrors === true
							})
						});
				});
			return;
		}
		try {
			this.channel.send(message)?.catch((error) => {
				if (!this.stopped) this.emit('messageerror', error);
			});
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
		this.shared?.close();
		this.channel.clear();
		this.stopped = true;
		if (!this.child.killed) this.child.kill('SIGKILL');
	}
}
