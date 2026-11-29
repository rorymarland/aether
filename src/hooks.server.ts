import { building } from '$app/env';
import type { ServerInit } from '@sveltejs/kit/hooks';
import { startScheduler } from '#lib/server/scheduler.ts';

export const init: ServerInit = async () => {
	if (building || process.env.AETHER_DISABLE_SCHEDULER === '1') return;
	startScheduler();
};
