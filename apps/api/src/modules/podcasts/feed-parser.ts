import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { PublicUrlPolicy } from './public-url-policy.js';
import { checkRefresh, withinRefresh, type RefreshOptions } from './refresh-budget.js';
export interface ParsedEpisode { guid?: string; title: string; description: string; enclosureUrl?: string; publishedAt?: string; durationSeconds?: number; artworkUrl?: string }
/** Server-only feed metadata. Publisher addresses must not be serialized to browser clients. */
export interface ParsedFeed { title: string; description: string; artworkUrl?: string; categories?: string[]; episodes: ParsedEpisode[] }
export function sanitizeFeedText(value: string, max = 4000): string {
  return value.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '').replace(/<[^>]*>/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}
export async function parseFeed(xml: string, policy = new PublicUrlPolicy(), options: RefreshOptions = {}): Promise<ParsedFeed> {
  const deadline = Math.min(options.deadline ?? Date.now() + 10_000, Date.now() + 10_000);
  return withinRefresh({ ...options, deadline }, signal => parseWithinBudget(xml, policy, { deadline, signal }));
}
async function parseWithinBudget(xml: string, policy: PublicUrlPolicy, options: RefreshOptions): Promise<ParsedFeed> {
  checkRefresh(options);
  if (Buffer.byteLength(xml) > 5 * 1024 * 1024 || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new Error('Unsafe feed XML');
  const result: ParsedFeed = { title: '', description: '', episodes: [] };
  interface Node { name: string; parts: string[]; length: number }
  const stack: Node[] = [];
  const append = (node: Node | undefined, value: string) => {
    if (!node || node.length >= 20_000) return;
    const bounded = value.slice(0, 20_000 - node.length);
    node.parts.push(bounded); node.length += bounded.length;
  };
  let episode: ParsedEpisode | undefined;
  let root = ''; let count = 0;
  const parser = new SaxesParser({ xmlns: true });
  const attr = (tag: SaxesTagNS, name: string): string => Object.values(tag.attributes).find(a => a.local === name)?.value ?? '';
  parser.on('opentag', tag => {
    const name = tag.local.toLowerCase();
    if (!stack.length) { root = name; if (!['rss', 'feed', 'rdf'].includes(root)) throw new Error('Unsupported feed'); }
    stack.push({ name, parts: [], length: 0 });
    if (stack.length > 32) throw new Error('Feed XML depth limit');
    if (name === 'item' || name === 'entry') { count++; episode = count <= 20 ? { title: '', description: '' } : undefined; }
    if (episode && name === 'enclosure') episode.enclosureUrl = attr(tag, 'url').slice(0, 4096);
    if (episode && name === 'link' && attr(tag, 'rel') === 'enclosure') episode.enclosureUrl = attr(tag, 'href').slice(0, 4096);
    if (!stack.some(n => n.name === 'item' || n.name === 'entry') && name === 'category' && attr(tag, 'text')) result.categories = [...new Set([...(result.categories ?? []), sanitizeFeedText(attr(tag, 'text'), 100)])].slice(0, 30);
    const inEntry = stack.some(n => n.name === 'item' || n.name === 'entry');
    const target = inEntry ? episode : result;
    if (target && name === 'image' && attr(tag, 'href')) target.artworkUrl = attr(tag, 'href').slice(0, 4096);
  });
  const text = (value: string) => append(stack.at(-1), value);
  parser.on('text', text); parser.on('cdata', text);
  parser.on('closetag', () => {
    const node = stack.pop()!;
    const value = node.parts.join('');
    append(stack.at(-1), value);
    const name = node.name;
    if (!stack.some(n => n.name === 'item' || n.name === 'entry') && name === 'category' && value.trim()) result.categories = [...new Set([...(result.categories ?? []), sanitizeFeedText(value, 100)])].slice(0, 30);

    const inEntry = stack.some(n => n.name === 'item' || n.name === 'entry');
    const target = inEntry ? episode : result;
    if (target) {
      if (name === 'title' && !stack.some(n => n.name === 'image') && !target.title) target.title = sanitizeFeedText(value, 500);
      if (['description', 'summary', 'encoded', 'subtitle', 'content'].includes(name) && !target.description) target.description = sanitizeFeedText(value);
      if (['logo', 'icon'].includes(name) || name === 'url' && stack.some(n => n.name === 'image')) target.artworkUrl = value.trim().slice(0, 4096);
    }
    if (episode) {
      if (['guid', 'id'].includes(name)) episode.guid = value.trim().slice(0, 1000);
      if (['pubdate', 'published', 'updated'].includes(name)) { const date = new Date(value); if (Number.isFinite(date.getTime())) episode.publishedAt = date.toISOString(); }
      if (name === 'duration') { const parts = value.trim().split(':').map(Number); const duration = parts.reduce((sum, n) => sum * 60 + n, 0); if (Number.isFinite(duration) && duration >= 0 && duration < 604800) episode.durationSeconds = duration; }
    }
    if (name === 'item' || name === 'entry') { if (episode) result.episodes.push(episode); episode = undefined; }
  });
  parser.on('error', () => { throw new Error('Malformed feed XML'); });
  // Bound synchronous work per turn. Timers, cancellation, and other requests can
  // run between chunks, even for a single huge CDATA or a dense tree of tiny tags.
  for (let offset = 0; offset < xml.length; offset += 8192) {
    checkRefresh(options);
    parser.write(xml.slice(offset, offset + 8192));
    await yieldToEventLoop();
  }
  checkRefresh(options); parser.close();
  if (!root) throw new Error('Empty feed');
  await Promise.all([result, ...result.episodes].map(async item => {
    if (!item.artworkUrl) return;
    try { const target = await policy.resolveAndValidate(item.artworkUrl, options.signal); checkRefresh(options); item.artworkUrl = target.url.href; }
    catch (error) { checkRefresh(options); delete item.artworkUrl; }
  }));
  return result;
}
