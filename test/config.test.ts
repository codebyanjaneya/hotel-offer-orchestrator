import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';

describe('loadConfig', () => {
  it('applies defaults for an empty environment', () => {
    expect(loadConfig({})).toEqual({
      PORT: 3000,
      LOG_LEVEL: 'info',
      REDIS_URL: 'redis://localhost:6379',
      TEMPORAL_ADDRESS: 'localhost:7233',
      TEMPORAL_NAMESPACE: 'default',
      TEMPORAL_TASK_QUEUE: 'hotel-offers',
      SUPPLIER_A_URL: 'http://localhost:3000/supplierA/hotels',
      SUPPLIER_B_URL: 'http://localhost:3000/supplierB/hotels',
    });
  });

  it('parses provided values', () => {
    const config = loadConfig({ PORT: '8080', REDIS_URL: 'redis://redis:6379', TEMPORAL_ADDRESS: 'temporal:7233' });
    expect(config).toMatchObject({ PORT: 8080, REDIS_URL: 'redis://redis:6379', TEMPORAL_ADDRESS: 'temporal:7233' });
  });

  it('rejects invalid values and names every bad key without echoing values', () => {
    const run = () =>
      loadConfig({ PORT: 'abc', REDIS_URL: 'http://secret-host', TEMPORAL_ADDRESS: 'no-port', SUPPLIER_A_URL: 'ftp://secret-host/x' });
    expect(run).toThrow(/SUPPLIER_A_URL/);
    expect(run).toThrow(/PORT/);
    expect(run).toThrow(/REDIS_URL/);
    expect(run).toThrow(/TEMPORAL_ADDRESS/);
    expect(run).not.toThrow(/secret-host/);
  });
});
