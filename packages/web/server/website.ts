import { lookup } from 'node:dns';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { BlockList, isIPv6, type LookupFunction } from 'node:net';
import { isPubliclyReachable } from '@monabright/shared';

/**
 * Whether a business website opens, asked before a carrier does.
 *
 * A reviewer opens the site on the first day of a review that takes days, so a
 * dead link costs an agent a week and a second fee. The address is typed by
 * whoever is signed in and fetched from our server, so it only ever connects
 * to public addresses, checked on the connection itself and on every redirect.
 */

export interface WebsiteProblem {
  /** In words the agent can act on. */
  says: string;
  /**
   * False when it may only be us it does not answer: some hosts drop requests
   * from data centers. The agent is let through and staff are told.
   */
  sure: boolean;
}

const TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 127],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv6');
}

export const isPrivateAddress = (address: string): boolean =>
  PRIVATE.check(address, isIPv6(address) ? 'ipv6' : 'ipv4');

/** The name looked up for the connection itself, so what was checked is what is connected to. */
const publicOnly: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err, '', 0);
    const open = found.filter((a) => !isPrivateAddress(a.address));
    if (!open.length) {
      return callback(Object.assign(new Error('Not a public address.'), { code: 'EPRIVATE' }), '', 0);
    }
    if (options.all) callback(null, open);
    else callback(null, open[0]!.address, open[0]!.family);
  });
};

/** One request, and where it points next. The page itself is not read. */
function visit(url: URL, signal: AbortSignal): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http)(
      url,
      {
        lookup: publicOnly,
        signal,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; WebsiteCheck/1.0)', accept: 'text/html,*/*' },
      },
      (res) => {
        resolve({ status: res.statusCode ?? 0, location: res.headers.location });
        res.destroy();
      },
    );
    req.on('error', reject);
    req.end();
  });
}

export async function websiteProblem(address: string, open: typeof visit = visit): Promise<WebsiteProblem | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let url = new URL(address);
  const host = url.hostname;
  const refuse = (says: string): WebsiteProblem => ({ says, sure: true });
  try {
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      if (!isPubliclyReachable(url.href)) {
        return refuse(`${host} does not lead to a page the carriers can open.`);
      }
      const { status, location } = await open(url, signal);
      if (status >= 300 && status < 400 && location) {
        url = new URL(location, url);
        continue;
      }
      if (status === 404 || status === 410) {
        return refuse(`${host} opens to a “page not found”. Check the address, or publish the page first.`);
      }
      if (status >= 500) {
        return refuse(`${host} answers with an error right now (${status}). Try again once it opens for you.`);
      }
      // Anything else is a site that is there, including one that turns robots away.
      return null;
    }
    return refuse(`${host} keeps sending visitors from one address to another and never opens.`);
  } catch (e) {
    const code = String((e as { code?: string }).code ?? '');
    if (code === 'ENOTFOUND') return refuse(`There is no website at ${host}. Check the spelling.`);
    if (code === 'EPRIVATE') return refuse(`${host} does not lead to a page the carriers can open.`);
    if (code === 'ECONNREFUSED') return refuse(`${host} does not answer. Check that the website is live.`);
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(code)) {
      return refuse(`${host} opens with a security warning, because its certificate is not valid. Ask whoever hosts it to fix that.`);
    }
    return { says: `${host} did not answer our check. Open it yourself to be sure it is live.`, sure: false };
  }
}
