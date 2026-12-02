import { randomUUID } from 'node:crypto';
import { Client, Connection } from '@temporalio/client';
import { WORKFLOW_EXECUTION_TIMEOUT_MS } from '../activity-options';
import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createRedisClient } from '../redis';
import type { hotelOffersWorkflow } from '../workflows';
import { createApp } from './app';
import type { HotelSearch } from './hotels';

const START_DEADLINE_MS = 5_000; // Temporal unreachable → fail fast with 503
const RESULT_GRACE_MS = 5_000; // allow the 30 s workflow timeout to surface as a TimeoutFailure first

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL, 'api');

const redis = createRedisClient(config.REDIS_URL, log);

// Lazy: the API starts even if Temporal is momentarily unavailable; /health and 503s report it.
const temporal = Connection.lazy({ address: config.TEMPORAL_ADDRESS });
const client = new Client({ connection: temporal, namespace: config.TEMPORAL_NAMESPACE });

const search: HotelSearch = async (input, requestId) => {
  const workflowId = `hotels-${input.city.replace(/ /g, '-')}-${randomUUID()}`; // unique per request
  const handle = await temporal.withDeadline(Date.now() + START_DEADLINE_MS, () =>
    client.workflow.start<typeof hotelOffersWorkflow>('hotelOffersWorkflow', {
      taskQueue: config.TEMPORAL_TASK_QUEUE,
      workflowId,
      args: [input],
      workflowExecutionTimeout: WORKFLOW_EXECUTION_TIMEOUT_MS,
    }),
  );
  log.info({ requestId, workflowId, city: input.city }, 'hotel search workflow started');
  return temporal.withDeadline(Date.now() + WORKFLOW_EXECUTION_TIMEOUT_MS + RESULT_GRACE_MS, () => handle.result());
};

const app = createApp({
  log,
  supplierUrls: { 'Supplier A': config.SUPPLIER_A_URL, 'Supplier B': config.SUPPLIER_B_URL },
  checks: {
    redis: () => redis.ping(),
    temporal: () => temporal.withDeadline(Date.now() + 2_000, () => temporal.healthService.check({})),
  },
  search,
});

const server = app.listen(config.PORT, () => log.info({ port: config.PORT }, 'api listening'));

const shutdown = (signal: string): void => {
  log.info({ signal }, 'api shutting down');
  server.close(() => {
    void Promise.allSettled([redis.quit(), temporal.close()]).then(() => process.exit(0));
  });
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
