import { DefaultLogger, NativeConnection, Runtime, Worker, type LogLevel } from '@temporalio/worker';
import { createRedisActivities } from './activities/redis';
import { createSupplierActivities } from './activities/suppliers';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { createRedisClient } from './redis';

const SDK_LEVEL: Record<string, LogLevel> = { trace: 'TRACE', debug: 'DEBUG', info: 'INFO', warn: 'WARN', error: 'ERROR', fatal: 'ERROR', silent: 'ERROR' };

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger(config.LOG_LEVEL, 'worker');

  // Route Temporal SDK + workflow `log` output through pino so every worker line is structured JSON.
  const sdkLog = log.child({ source: 'temporal-sdk' });
  Runtime.install({
    logger: new DefaultLogger(SDK_LEVEL[config.LOG_LEVEL] ?? 'INFO', ({ level, message, meta }) => {
      const fn = level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : level === 'INFO' ? 'info' : level === 'DEBUG' ? 'debug' : 'trace';
      sdkLog[fn](meta ?? {}, message);
    }),
  });

  // Bounded: fail fast instead of queueing while disconnected; Temporal retries the activity.
  const redis = createRedisClient(config.REDIS_URL, log, { enableOfflineQueue: false });

  const connection = await NativeConnection.connect({ address: config.TEMPORAL_ADDRESS });
  try {
    const activities = {
      ...createSupplierActivities({ urls: { 'Supplier A': config.SUPPLIER_A_URL, 'Supplier B': config.SUPPLIER_B_URL }, log }),
      ...createRedisActivities({ redis, log }),
    };
    const worker = await Worker.create({
      connection,
      namespace: config.TEMPORAL_NAMESPACE,
      taskQueue: config.TEMPORAL_TASK_QUEUE,
      workflowsPath: require.resolve('./workflows'),
      activities,
    });
    log.info(
      { taskQueue: config.TEMPORAL_TASK_QUEUE, address: config.TEMPORAL_ADDRESS, activities: Object.keys(activities) },
      'worker started',
    );
    await worker.run(); // resolves after SIGINT/SIGTERM-triggered graceful shutdown
    log.info('worker stopped');
  } finally {
    await Promise.allSettled([connection.close(), redis.quit()]);
  }
}

main().catch((err: unknown) => {
  createLogger('error', 'worker').fatal({ err }, 'worker failed');
  process.exit(1);
});
