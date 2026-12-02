import { pino } from 'pino';

export const createLogger = (level: string, service: string) => pino({ level, base: { service } });
