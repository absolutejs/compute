import { defineJobs, t } from '@absolutejs/queue';
import { createPostgresJobStore } from '@absolutejs/queue-postgres/postgres';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const root = process.argv[2]!;
export const jobs = defineJobs({ double: t.Object({ n: t.Number() }) });
export function connect(max = 2, onclose?: () => void) {
	const client = postgres(readFileSync(join(root, 'db'), 'utf8'), {
		prepare: false,
		...(onclose ? { onclose } : {}),
		max,
		connect_timeout: 4
	});
	return { client, store: createPostgresJobStore({ jobs, client }) };
}
export async function waitFor(probe: () => Promise<boolean>, label: string) {
	const deadline = Date.now() + 12000;
	while (!(await probe())) {
		if (Date.now() > deadline) throw Error('Timed out: ' + label);
		await Bun.sleep(10);
	}
}
