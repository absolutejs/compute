import { Elysia } from 'elysia';
import { createPool, type ComputePool, type PoolOptions } from './index.js';

/** A supplied pool belongs to the caller and can also serve Queue handlers. */
export function compute(options: PoolOptions | ComputePool = {}) {
	const shared = 'run' in options;
	const pool = shared ? options : createPool(options);
	return new Elysia({ name: '@absolutejs/compute' })
		.decorate('compute', pool)
		.onStop(() => {
			if (!shared) return pool.close();
		});
}
