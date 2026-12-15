import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

// Match the scheduler's Worker events without creating another scheduler.
// The slot stays occupied until the OS reports exit, including after a kill.
export class ProcessWorker extends EventEmitter {
	private readonly child: Bun.Subprocess;
	constructor(entry: URL) {
		super();
		this.child = Bun.spawn({
			cmd: [process.execPath, '--no-env-file', fileURLToPath(entry)],
			// A compiled Absolute server can reuse its embedded Bun runtime.
			env: { ...process.env, BUN_BE_BUN: '1' },
			stdin: 'ignore',
			stdout: 'inherit',
			stderr: 'inherit',
			serialization: 'advanced',
			ipc: (message) => {
				if (!message || typeof message !== 'object') return;
				// Do not send the next job reentrantly from a Windows IPC callback.
				if (process.platform === 'win32')
					setImmediate(() => this.emit('message', message));
				else this.emit('message', message);
			},
			onExit: () => {
				this.emit('exit');
			}
		});
	}
	postMessage(message: unknown) {
		this.child.send(message);
	}
	ref() {
		this.child.ref();
	}
	unref() {
		this.child.unref();
	}
	terminate() {
		if (!this.child.killed) this.child.kill('SIGKILL');
	}
}
