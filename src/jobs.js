import { randomUUID } from 'crypto';
import { cacheGet, cacheSet } from './redis.js';

const JOB_TTL_SEC = 3600;

export async function createJob(jewellerId, kind, initialMessage = 'Queued…') {
  const id = randomUUID();
  const job = {
    id,
    jeweller_id: jewellerId,
    kind,
    status: 'queued',
    progress: 0,
    message: initialMessage,
    result: null,
    error: null,
    created_at: new Date().toISOString(),
  };
  await cacheSet(`kitaab:job:${id}`, job, JOB_TTL_SEC);
  return job;
}

export async function updateJob(id, patch) {
  const cur = await cacheGet(`kitaab:job:${id}`);
  if (!cur) return null;
  const next = { ...cur, ...patch, updated_at: new Date().toISOString() };
  await cacheSet(`kitaab:job:${id}`, next, JOB_TTL_SEC);
  return next;
}

export async function getJob(id) {
  return cacheGet(`kitaab:job:${id}`);
}
