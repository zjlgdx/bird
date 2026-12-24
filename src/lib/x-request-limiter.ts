// Ported from transitive-bullshit/bird 0.7.1 (MIT). Changed here: cooldowns are kept per endpoint,
// long waits are announced on stderr, and a lock left by a killed process is taken over.
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const REQUEST_INTERVAL_MS = 100;
const SEARCH_INTERVAL_MS = 5_000;
const DEFAULT_COOLDOWN_MS = 15 * 60_000;
const RESET_GRACE_MS = 5_000;
const LOCK_TIMEOUT_MS = 5_000;
// The lock is held for one small read and write, so an old one belongs to a process that died.
const STALE_LOCK_MS = 30_000;
const ANNOUNCE_WAIT_MS = 10_000;
const ACCOUNT_WIDE = '*';

type PacingState = { nextRequestAt: number; nextSearchAt: number; cooldowns: Record<string, number> };
type RequestKind = { operation: string; search: boolean };

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

async function sleep(ms: number): Promise<void> {
  // Keep individual timers below Node's signed 32-bit limit.
  await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2_147_483_647)));
}

function classifyRequest(url: string): RequestKind | undefined {
  const { hostname, pathname } = new URL(url);
  if (
    hostname !== 'x.com' &&
    !hostname.endsWith('.x.com') &&
    hostname !== 'twitter.com' &&
    !hostname.endsWith('.twitter.com')
  ) {
    return undefined;
  }
  // /i/api/graphql/<queryId>/<Operation>: the quota belongs to the operation, whatever the query ID.
  const operation = pathname.includes('/graphql/') ? pathname.slice(pathname.lastIndexOf('/') + 1) : pathname;
  return { operation, search: operation === 'SearchTimeline' };
}

function getCooldown(response: Response, operation: string, now: number): { scope: string; until: number } | undefined {
  const remaining = response.headers?.get('x-rate-limit-remaining');
  if (response.status !== 429 && remaining !== '0') {
    return undefined;
  }
  const retryAfter = response.headers?.get('retry-after');
  const retrySeconds = retryAfter ? Number(retryAfter) : Number.NaN;
  const retryAt = Number.isFinite(retrySeconds)
    ? now + Math.max(0, retrySeconds) * 1_000
    : retryAfter
      ? Date.parse(retryAfter)
      : Number.NaN;
  const resetHeader = response.headers?.get('x-rate-limit-reset');
  const resetAt = resetHeader ? Number(resetHeader) * 1_000 : Number.NaN;
  const hints = [retryAt, resetAt].filter((at) => Number.isFinite(at) && at > now);
  return {
    // Quota headers describe one endpoint. A 429 without them may be about the account, so stop everything.
    scope: Number.isFinite(resetAt) && resetAt > now ? operation : ACCOUNT_WIDE,
    until: hints.length > 0 ? Math.max(...hints) + RESET_GRACE_MS : now + DEFAULT_COOLDOWN_MS,
  };
}

/** Account-scoped pacing shared by CLI invocations and library clients on this machine. */
export class XRequestLimiter {
  private readonly statePath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    authToken: string,
    private readonly stateDirectory = process.env.BIRD_RATE_LIMIT_DIR ||
      join(homedir(), '.config', 'bird', 'rate-limits'),
  ) {
    const accountKey = createHash('sha256').update(authToken).digest('hex');
    this.statePath = join(stateDirectory, `${accountKey}.json`);
  }

  async run(url: string, request: () => Promise<Response>): Promise<Response> {
    const kind = classifyRequest(url);
    if (!kind) {
      return request();
    }
    const pending = this.queue.then(async () => {
      await this.waitForTurn(kind);
      const response = await request();
      const cooldown = getCooldown(response, kind.operation, Date.now());
      if (cooldown) {
        await this.updateState((state) => {
          state.cooldowns[cooldown.scope] = Math.max(state.cooldowns[cooldown.scope] ?? 0, cooldown.until);
        });
      }
      return response;
    });
    // A failed request still consumes its slot, but must not poison subsequent calls.
    this.queue = pending.catch(() => {});
    return pending;
  }

  private async waitForTurn(kind: RequestKind): Promise<void> {
    let announced = 0;
    while (true) {
      const { waitMs, cooldownUntil } = await this.updateState((state) => {
        const now = Date.now();
        const cooldownUntil = Math.max(state.cooldowns[kind.operation] ?? 0, state.cooldowns[ACCOUNT_WIDE] ?? 0);
        const readyAt = Math.max(state.nextRequestAt, kind.search ? state.nextSearchAt : 0, cooldownUntil);
        if (readyAt > now) {
          return { waitMs: readyAt - now, cooldownUntil };
        }
        state.nextRequestAt = now + REQUEST_INTERVAL_MS;
        if (kind.search) {
          state.nextSearchAt = now + SEARCH_INTERVAL_MS;
        }
        return { waitMs: 0, cooldownUntil };
      });
      if (waitMs === 0) {
        return;
      }
      // Without this a wait of up to 15 minutes looks like a hang.
      if (waitMs >= ANNOUNCE_WAIT_MS && cooldownUntil > announced) {
        announced = cooldownUntil;
        const until = new Date(cooldownUntil).toISOString();
        process.stderr.write(
          `bird: X quota used up for ${kind.operation}; waiting ${Math.ceil(waitMs / 1_000)}s, until ${until}\n`,
        );
      }
      // Re-read after sleeping: another process may have extended the cooldown.
      await sleep(waitMs);
    }
  }

  private async updateState<T>(update: (state: PacingState) => T): Promise<T> {
    await mkdir(this.stateDirectory, { recursive: true, mode: 0o700 });
    const lockPath = `${this.statePath}.lock`;
    const lock = await this.acquireLock(lockPath);
    try {
      const state = await this.readState();
      const result = update(state);
      const now = Date.now();
      state.cooldowns = Object.fromEntries(Object.entries(state.cooldowns).filter(([, until]) => until > now));
      // Rename keeps a crash during writing from truncating the previous state.
      const temporaryPath = `${this.statePath}.tmp`;
      await writeFile(temporaryPath, JSON.stringify(state), { mode: 0o600 });
      await rename(temporaryPath, this.statePath);
      return result;
    } finally {
      await lock.close();
      await unlink(lockPath);
    }
  }

  private async acquireLock(lockPath: string) {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (true) {
      try {
        return await open(lockPath, 'wx', 0o600);
      } catch (error) {
        if (!isErrorCode(error, 'EEXIST')) {
          throw error;
        }
        if (await this.removeStaleLock(lockPath)) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Rate-limit state is locked: ${lockPath}. Delete that file if no other bird is running.`);
        }
        await sleep(100);
      }
    }
  }

  private async removeStaleLock(lockPath: string): Promise<boolean> {
    try {
      if (Date.now() - (await stat(lockPath)).mtimeMs < STALE_LOCK_MS) {
        return false;
      }
      await unlink(lockPath);
    } catch (error) {
      // Released or taken over in the meantime: try again.
      if (!isErrorCode(error, 'ENOENT')) {
        throw error;
      }
    }
    return true;
  }

  private async readState(): Promise<PacingState> {
    try {
      const state = JSON.parse(await readFile(this.statePath, 'utf8')) as PacingState;
      if (
        !state ||
        ![state.nextRequestAt, state.nextSearchAt].every(isTimestamp) ||
        !state.cooldowns ||
        typeof state.cooldowns !== 'object' ||
        !Object.values(state.cooldowns).every(isTimestamp)
      ) {
        throw new Error('Invalid pacing state');
      }
      return state;
    } catch (error) {
      if (isErrorCode(error, 'ENOENT')) {
        return { nextRequestAt: 0, nextSearchAt: 0, cooldowns: {} };
      }
      throw new Error(`Cannot read rate-limit state: ${this.statePath}`, { cause: error });
    }
  }
}
