import type { TaskTiming } from './index.js';

// Store one count per interval. Convert to cumulative counts only on scrape.
const seconds = [
	0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25,
	0.5, 1, 2.5, 5, 10, 30
];
function distribution() {
	const bins = new Float64Array(seconds.length);
	let count = 0;
	let sum = 0;
	return {
		record(ms: number | undefined) {
			if (ms === undefined) return;
			const value = ms / 1000;
			count++;
			sum += value;
			for (let i = 0; i < seconds.length; i++) {
				if (value <= seconds[i]!) {
					bins[i]!++;
					break;
				}
			}
		},
		snapshot() {
			let cumulative = 0;
			return {
				count,
				sum,
				buckets: seconds.map((le, i) => ({
					le,
					count: (cumulative += bins[i]!)
				}))
			};
		}
	};
}

function workload() {
	const outcomes: Record<TaskTiming['outcome'], number> = {
		completed: 0,
		failed: 0,
		aborted: 0,
		OVERLOADED: 0,
		NO_CAPACITY: 0,
		CLOSED: 0,
		TIMEOUT: 0,
		EXIT: 0,
		STARTUP: 0
	};
	const queue = distribution(),
		execution = distribution(),
		total = distribution();
	return {
		record(event: TaskTiming) {
			outcomes[event.outcome]++;
			queue.record(event.queueMs);
			execution.record(event.executionMs);
			total.record(event.totalMs);
		},
		snapshot() {
			return {
				outcomes: { ...outcomes },
				queueSeconds: queue.snapshot(),
				executionSeconds: execution.snapshot(),
				totalSeconds: total.snapshot()
			};
		}
	};
}
export function createMeasurements() {
	const foreground = workload(),
		background = workload();
	return {
		record(event: TaskTiming) {
			(event.background ? background : foreground).record(event);
		},
		snapshot() {
			return {
				foreground: foreground.snapshot(),
				background: background.snapshot()
			};
		}
	};
}
