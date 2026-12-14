import { Database } from 'bun:sqlite';
import { defineTask } from '../../src';

const db = new Database(':memory:');
const aggregate = db.query<{ region: string; total: number }, [string]>(
	"select value->>'region' as region, sum(value->>'cents') as total from json_each(?) where value->>'paid' = 1 group by region order by region"
);
type Order = { region: string; paid: boolean; cents: number };
export default defineTask(
	import.meta.url,
	({
		data,
		mode
	}: {
		data: string;
		mode: 'typescript' | 'sqlite' | 'gzip';
	}) => {
		if (mode === 'gzip') return Bun.gzipSync(data, { level: 6 });
		if (mode === 'sqlite') return aggregate.all(data);
		const totals = new Map<string, number>();
		for (const order of JSON.parse(data) as Order[]) {
			if (order.paid)
				totals.set(order.region, (totals.get(order.region) ?? 0) + order.cents);
		}
		return [...totals.keys()]
			.sort()
			.map((region) => ({ region, total: totals.get(region)! }));
	}
);
