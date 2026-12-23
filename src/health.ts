/**
 * `@absolutejs/compute/health` — the health check of compute pools, for
 * `@absolutejs/health`. It is described, so a status page can import it, and
 * it is for the team.
 *
 *   const checker = createHealthChecker({ checks: createComputeHealthChecks() });
 *
 * Nothing to wire: every pool records how its tasks end, keyed by the pool's
 * `name` (default "pool"). A handler throwing is the app's code, not the
 * pool, and a caller cancelling or the pool closing count as neither.
 * Messages name pools and outcome kinds only: never an input or error text.
 */
import type {
	CheckResult,
	HealthCheckDefinition,
	HealthDescription,
	HealthStatus
} from '@absolutejs/health';
import {
	computeCounts,
	computeHealthEvents,
	type ComputeFailureKind,
	type ComputeHealthEvent,
	type ComputeHealthSeries
} from './healthLog.js';

export {
	clearComputeHealthLog,
	recordComputeFailure,
	recordComputeProblem,
	recordComputeSuccess,
	COMPUTE_FAILURE,
	computeFailure,
	computeFailureKind,
	type ComputeFailureKind,
	type ComputeHealthEvent,
	type ComputeHealthSeries
} from './healthLog.js';

export type ComputeHealthCheckName = 'compute_pools';

export type ComputeHealthOptions = {
	/** Suggested status page heading, for checks you make public. */
	group?: string;
	/** The window failures are counted over. Default 15 min. */
	windowMs?: number;
	/** Failures in a row, with no success between, that fail a check. Default 3. */
	failAfter?: number;
	/** After the checks are created, how long a failing check passes (with
	 *  `observed.wouldBe`). Default 2 min. */
	graceMs?: number;
	/** Leave out checks for parts the app doesn't use. */
	exclude?: readonly ComputeHealthCheckName[];
	/** Per check: change its title, impact, audience, group or summary. */
	describe?: Partial<
		Record<ComputeHealthCheckName, Partial<HealthDescription>>
	>;
	/** Clock, for tests. */
	now?: () => number;
};

const SOURCE = '@absolutejs/compute';
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Workers that can't start won't start on the next try either. */
const LASTING: readonly ComputeHealthEvent['kind'][] = ['configuration'];
const REASONS: Partial<Record<ComputeFailureKind, string>> = {
	busy: ': it is rate limiting or out of capacity',
	conflict: ': writes keep colliding',
	credentials: ": it refuses the app's credentials",
	down: ": it can't be reached",
	full: ': it is out of space',
	permission: ": it refuses the app's role",
	protocol: ": it answers in a way the app doesn't expect",
	readonly: ': it only accepts reads',
	schema: ': its tables are missing or out of date',
	rejected: ': it refuses the request',
	timeout: ": it doesn't answer in time"
};

const verdict = (
	status: HealthStatus,
	message: string,
	observed?: Record<string, unknown>
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly ComputeHealthEvent[]) =>
	events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
	`${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, 'time', 'times');

const reason = (
	events: readonly ComputeHealthEvent[],
	words: Partial<Record<ComputeFailureKind, string>> = REASONS
) => {
	const [first] = events;
	return first &&
		first.kind !== 'success' &&
		events.every((event) => event.kind === first.kind)
		? (words[first.kind] ?? REASONS[first.kind] ?? '')
		: '';
};

/* How a pool's tasks end, in the pool's terms. */
const POOL_REASONS: Partial<Record<ComputeFailureKind, string>> = {
	busy: ': it is full and refusing work (maxPending, bufferedMiB or capacity)',
	configuration: ": its workers can't start",
	down: ': a worker died mid-task (a crash or a memory limit)',
	timeout: ': tasks run past timeoutMs'
};

export const createComputeHealthChecks = (
	options: ComputeHealthOptions = {}
) => {
	const now = options.now ?? Date.now;
	const createdAt = now();
	const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
	const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const excluded = new Set(options.exclude ?? []);
	const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

	const graced = (result: CheckResult): CheckResult =>
		result.status !== 'pass' && now() - createdAt < graceMs
			? verdict('pass', `Starting: ${result.message}`, {
					...result.observed,
					wouldBe: result.status
				})
			: result;

	const checks: HealthCheckDefinition[] = [];
	const add = (
		name: ComputeHealthCheckName,
		description: Omit<HealthDescription, 'impact'> &
			Partial<Pick<HealthDescription, 'impact'>>,
		check: () => CheckResult | Promise<CheckResult>
	) => {
		if (excluded.has(name)) return;
		const audience =
			options.describe?.[name]?.audience ?? description.audience ?? 'team';
		checks.push({
			check: async () => graced(await check()),
			describe: {
				impact: 'degraded',
				...(options.group && audience === 'public' && { group: options.group }),
				...description,
				...options.describe?.[name],
				audience,
				source: SOURCE
			},
			kind: 'readiness',
			name
		});
	};

	/* Each part is judged by itself, so one that always fails can't hide behind
	 * the others. */
	const judge = (
		series: ComputeHealthSeries,
		words: { failed: string; working: string },
		settings: {
			keys?: (key: string) => boolean;
			quiet?: ComputeFailureKind;
			reasons?: Partial<Record<ComputeFailureKind, string>>;
			share?: number;
		} = {}
	) => {
		const since = now() - windowMs;
		const tolerated = settings.share ?? 0;
		const events = computeHealthEvents(series).filter(
			(event) => event.at >= since && (settings.keys?.(event.key) ?? true)
		);
		const byPart = new Map<string, ComputeHealthEvent[]>();
		for (const event of events)
			byPart.set(event.key, [...(byPart.get(event.key) ?? []), event]);
		const parts = [...byPart].map(([key, own]) => {
			const counts = computeCounts(series, key, since);
			return {
				counts,
				failures: own.filter((event) => !event.ok),
				key,
				row: failuresInRow(own),
				share: counts.failed / Math.max(1, counts.failed + counts.ok)
			};
		});
		const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
		const observed = {
			failing: parts
				.filter((part) => part.failures.length > 0)
				.map((part) => part.key),
			failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
			failuresInRow: worst[0]?.row.length ?? 0,
			successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
			windowMs
		};
		const stays = worst.find(({ row }) => {
			const last = row.at(-1);
			return last !== undefined && LASTING.includes(last.kind);
		});
		if (stays)
			return verdict(
				'fail',
				`${words.failed}${reason(stays.row.slice(-1), settings.reasons)}`,
				observed
			);
		const [longest] = worst;
		if (longest && longest.row.length >= failAfter)
			return verdict(
				'fail',
				`${words.failed} ${times(longest.row.length)} in a row${reason(longest.row, settings.reasons)}`,
				observed
			);
		const message = (part: (typeof parts)[number]) =>
			`${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures, settings.reasons)}`;
		const broken = parts.find(
			({ counts, share }) =>
				counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE
		);
		if (broken) return verdict('fail', message(broken), observed);
		// A quiet kind only counts in a row or as a broken share: anyone can
		// send one forged request.
		const some = parts.find(
			({ failures, share }) =>
				failures.some((event) => event.kind !== settings.quiet) &&
				share >= tolerated
		);
		if (some) return verdict('warn', message(some), observed);
		return verdict('pass', words.working, observed);
	};

	add(
		'compute_pools',
		{
			summary:
				"A compute pool's workers die, can't start, run past their timeout, or the pool is full and refuses work. Each pool is judged by its name. Workers that can't start fail at once; the rest warn, and fail after 3 in a row or half of at least 5.",
			title: 'Compute pools'
		},
		() =>
			judge(
				'tasks',
				{
					failed: 'A compute pool failed',
					working: 'Compute pools run their tasks'
				},
				{ reasons: POOL_REASONS }
			)
	);

	return checks;
};
