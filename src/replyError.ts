export function replyError(
	error: unknown,
	{
		maxReplyBytes,
		sanitizeErrors
	}: { maxReplyBytes: number; sanitizeErrors: boolean }
) {
	let details = {
		name: 'Error',
		message: 'Compute task failed',
		stack: undefined as string | undefined
	};
	if (!sanitizeErrors) {
		try {
			const e = error instanceof Error ? error : new Error(String(error));
			const { name, message, stack } = e;
			if (
				typeof name === 'string' &&
				typeof message === 'string' &&
				(stack === undefined || typeof stack === 'string') &&
				Buffer.byteLength(name) +
					Buffer.byteLength(message) +
					Buffer.byteLength(stack ?? '') <=
					Math.min(maxReplyBytes, 8192)
			)
				details = { name, message, stack };
		} catch {
			/* Unreadable error fields never cross the worker boundary. */
		}
	}
	return details;
}
