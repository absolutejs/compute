import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		'Reserve foreground worker capacity per process with reserveForeground. Bound Queue handlers automatically mark work as background.',
	symbols: ['PoolOptions', 'RunOptions', 'createScheduler', 'bindTask']
};
