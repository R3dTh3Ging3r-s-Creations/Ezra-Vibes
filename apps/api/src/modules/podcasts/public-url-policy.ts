import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
export interface DnsAddress { address: string; family: number }
export type PublicResolver = (hostname: string, signal?: AbortSignal) => Promise<DnsAddress[]>;
export interface ValidatedPublicTarget { url: URL; address: string; family: 4 | 6; hostname: string }
const globalIpv6 = ipaddr.parseCIDR('2000::/3');
export function isPublicAddress(address: string): boolean {
  try {
    if (address === '168.63.129.16' || !isIP(address)) return false;
    const parsed = ipaddr.parse(address);
    // Unicast is the library fallback, including unallocated IPv6. Only the
    // global-unicast allocation is eligible, with all special-purpose ranges denied.
    if (parsed.kind() === 'ipv6' && !parsed.match(globalIpv6)) return false;
    return parsed.range() === 'unicast';
  } catch { return false; }
}
/** Validate the original authority before WHATWG URL normalization loses its spelling. */
export function publicUrlReference(input: string | URL, base?: URL): URL {
  const raw = String(input);
  if (/[\u0000-\u0020\\]/.test(raw)) throw new Error('Invalid public URL syntax');
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) throw new Error('Invalid URL authority');
  const url = new URL(raw, base);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const authority = raw.match(/^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)/i)?.[1];
  if (isIP(hostname) === 4 && authority !== undefined && authority.split(':')[0] !== hostname) throw new Error('Alternate numeric address');
  return url;
}
export class PublicUrlPolicy {
  constructor(private readonly resolver: PublicResolver = hostname => lookup(hostname, { all: true, verbatim: true })) {}
  async resolveAndValidate(input: string | URL, signal?: AbortSignal): Promise<ValidatedPublicTarget> {
    if (signal?.aborted) throw new Error('Feed refresh cancelled');
    const url = publicUrlReference(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 4096) throw new Error('Invalid public URL');
    if ([...url.searchParams.keys()].some(key => /token|secret|password|credential|auth|api.?key|signature/i.test(key))) throw new Error('Credential-bearing URL');
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || !hostname.includes('.') && !isIP(hostname)) throw new Error('Local destination');
    const answers = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await this.resolver(hostname, signal);
    if (signal?.aborted) throw new Error('Feed refresh cancelled');
    if (!answers.length || answers.some(answer => !isPublicAddress(answer.address))) throw new Error('Non-public destination');
    return { url, address: answers[0].address, family: isIP(answers[0].address) as 4 | 6, hostname };
  }
}
