import { allOrgIds, lastModelRun } from '@monabright/db';
import { classifyModelError, pingModel } from '@monabright/agents';
import { liveReady } from './coach-live.js';

/**
 * Is this deployment actually able to work?
 *
 * /api/health answers a different question: are the environment variables
 * present. That was enough while the only way to run this was on somebody's
 * laptop with a .env.local they had just written. It is not enough for a
 * deployment, because a variable that is present and wrong looks exactly like
 * a variable that is right — health says fine, and then the first click
 * returns 500 with the reason buried in a log nobody has open.
 *
 * So this one tries. It asks the database for something trivial and the model
 * provider for its list of models, and reports what each said. Both are cheap:
 * the first is an indexed read of ids, the second is a free endpoint that
 * spends no tokens.
 *
 * It is deliberately readable in a browser address bar. When somebody says
 * "the app is broken", this is the URL that answers it.
 */

export interface Readiness {
  ok: boolean;
  /** Variables the live path needs and does not have. */
  missingEnv: string[];
  database: { ok: boolean; detail: string };
  model: { ok: boolean; detail: string };
}

export async function readiness(): Promise<Readiness> {
  const env = liveReady();

  const database = env.ok
    ? await tried(async () => {
        const orgs = await allOrgIds();
        return `reachable, ${orgs.length} org${orgs.length === 1 ? '' : 's'}`;
      })
    : { ok: false, detail: 'not attempted — the keys for it are missing' };

  const model = env.ok
    ? await tried(async () => {
        const name = await pingModel();

        /**
         * Reachable is not the same as answering.
         *
         * Listing models is free, and a free call is not held to the
         * workspace's spending limit — so this said "reachable" while every
         * real conversation was being refused with "you have reached your
         * specified workspace API usage limits". The last real call is the
         * honest answer, and it is already on record.
         */
        const last = await lastModelRun();
        if (last?.status === 'error' && last.error) {
          const known = classifyModelError(new Error(last.error));
          if (known) throw new Error(`${known.userMessage} (last real call ${last.at})`);
        }
        return `reachable, answering as ${name}`;
      })
    : { ok: false, detail: 'not attempted — ANTHROPIC_API_KEY is missing' };

  return {
    ok: env.ok && database.ok && model.ok,
    missingEnv: env.missing,
    database,
    model,
  };
}

/**
 * Runs a check and keeps whatever it says.
 *
 * The message is the entire point — "Invalid API key" and "fetch failed" send
 * somebody to two different places, and flattening both to false would make
 * this endpoint as useless as the 500 it exists to explain. These responses
 * are read by whoever deployed the thing, not by a customer.
 */
async function tried(check: () => Promise<string>): Promise<{ ok: boolean; detail: string }> {
  try {
    return { ok: true, detail: await check() };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
