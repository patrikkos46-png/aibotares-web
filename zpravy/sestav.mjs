#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const USER_AGENT = 'AresZpravy/1.0 (+https://aibotares.cz/zpravy.html)';

export const TOPICS = [
  'Hypotéky a sazby',
  'Nájem',
  'Komerční a investice',
  'Zákony a úřady',
  'Stavba',
  'Ceny a trh',
];

const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

const SAMPLE_FILES = {
  'kurzy-reality': 'kurzy-reality.xml',
  'kurzy-hypoteky': 'kurzy-hypoteky.xml',
  'tzb-info': 'tzb-stavba.xml',
  cnb: 'cnb.xml',
  csu: 'csu.xml',
  mmr: 'mmr.xml',
};

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const HTML_ENTITIES = {
  amp: '&',
  AMP: '&',
  lt: '<',
  LT: '<',
  gt: '>',
  GT: '>',
  quot: '"',
  QUOT: '"',
  apos: "'",
  nbsp: '\u00a0',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  sbquo: '‚',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  bull: '•',
  middot: '·',
  copy: '©',
  COPY: '©',
  reg: '®',
  REG: '®',
  trade: '™',
  deg: '°',
  times: '×',
  divide: '÷',
  euro: '€',
  pound: '£',
  sect: '§',
  para: '¶',
  aacute: 'á',
  Aacute: 'Á',
  accute: 'á',
  cacute: 'ć',
  Cacute: 'Ć',
  ccaron: 'č',
  Ccaron: 'Č',
  dcaron: 'ď',
  Dcaron: 'Ď',
  eacute: 'é',
  Eacute: 'É',
  ecaron: 'ě',
  Ecaron: 'Ě',
  iacute: 'í',
  Iacute: 'Í',
  lacute: 'ĺ',
  Lacute: 'Ĺ',
  lcaron: 'ľ',
  Lcaron: 'Ľ',
  nacute: 'ń',
  Nacute: 'Ń',
  ncaron: 'ň',
  Ncaron: 'Ň',
  oacute: 'ó',
  Oacute: 'Ó',
  ocirc: 'ô',
  Ocirc: 'Ô',
  rcaron: 'ř',
  Rcaron: 'Ř',
  sacute: 'ś',
  Sacute: 'Ś',
  scaron: 'š',
  Scaron: 'Š',
  tcaron: 'ť',
  Tcaron: 'Ť',
  uacute: 'ú',
  Uacute: 'Ú',
  uring: 'ů',
  Uring: 'Ů',
  yacute: 'ý',
  Yacute: 'Ý',
  zcaron: 'ž',
  Zcaron: 'Ž',
};

const NUMERIC_ENTITY_SUBSTITUTIONS = new Map([
  [0x80, '€'],
  [0x82, '‚'],
  [0x83, 'ƒ'],
  [0x84, '„'],
  [0x85, '…'],
  [0x86, '†'],
  [0x87, '‡'],
  [0x88, 'ˆ'],
  [0x89, '‰'],
  [0x8a, 'Š'],
  [0x8b, '‹'],
  [0x8c, 'Œ'],
  [0x8e, 'Ž'],
  [0x91, '‘'],
  [0x92, '’'],
  [0x93, '“'],
  [0x94, '”'],
  [0x95, '•'],
  [0x96, '–'],
  [0x97, '—'],
  [0x98, '˜'],
  [0x99, '™'],
  [0x9a, 'š'],
  [0x9b, '›'],
  [0x9c, 'œ'],
  [0x9e, 'ž'],
  [0x9f, 'Ÿ'],
]);

function decodeEntitiesOnce(value) {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/gi,
    (match, decimal, hexadecimal, name) => {
      if (decimal !== undefined || hexadecimal !== undefined) {
        const codePoint = decimal !== undefined
          ? Number.parseInt(decimal, 10)
          : Number.parseInt(hexadecimal, 16);
        if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
          return match;
        }
        if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match;
        return NUMERIC_ENTITY_SUBSTITUTIONS.get(codePoint) ?? String.fromCodePoint(codePoint);
      }

      if (Object.hasOwn(HTML_ENTITIES, name)) return HTML_ENTITIES[name];
      const lowerName = name.toLowerCase();
      return HTML_ENTITIES[lowerName] ?? match;
    },
  );
}

export function decodeEntities(value) {
  let decoded = String(value);
  for (let pass = 0; pass < 4; pass += 1) {
    const next = decodeEntitiesOnce(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function textFromMarkup(rawValue) {
  let value = String(rawValue ?? '');
  value = value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  value = value.replace(/<!--[\s\S]*?-->/g, '');
  value = decodeEntities(value);
  value = value.replace(/<[^>]*>/g, '');
  value = decodeEntities(value);
  return value.replace(/\s+/g, ' ').trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tagContent(block, names) {
  for (const name of names) {
    const escapedName = escapeRegExp(name);
    const match = block.match(
      new RegExp(`<${escapedName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escapedName}\\s*>`, 'i'),
    );
    if (match) return match[1];
  }
  return '';
}

function parseAttributes(rawAttributes) {
  const attributes = {};
  const pattern = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of rawAttributes.matchAll(pattern)) {
    const key = match[1].toLowerCase();
    attributes[key] = decodeEntities(match[2] ?? match[3] ?? '');
  }
  return attributes;
}

function feedLink(block) {
  const textLink = tagContent(block, ['link']);
  if (textLink) {
    const value = textFromMarkup(textLink);
    if (value) return value;
  }

  let fallback = '';
  for (const match of block.matchAll(/<link\b([^>]*)\/?>/gi)) {
    const attributes = parseAttributes(match[1]);
    if (!attributes.href) continue;
    const relation = (attributes.rel ?? '').toLowerCase();
    if (!relation || relation === 'alternate') return attributes.href;
    if (!fallback) fallback = attributes.href;
  }
  return fallback;
}

function articleFieldsOnly(block) {
  return block
    .replace(
      /<(description|content|summary|image|enclosure|media:[a-z0-9_-]+)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      '',
    )
    .replace(
      /<(?:description|content|summary|image|enclosure|media:[a-z0-9_-]+)\b[^>]*\/>/gi,
      '',
    );
}

function normalizeCharset(label) {
  if (!label) return '';
  return String(label)
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .toLowerCase()
    .replace(/^cp-?1250$/, 'windows-1250')
    .replace(/^win-?1250$/, 'windows-1250')
    .replace(/^utf-?8$/, 'utf-8')
    .replace(/^utf-?16be$/, 'utf-16be')
    .replace(/^utf-?16le$/, 'utf-16le')
    .replace(/^utf-?16$/, 'utf-16le');
}

function xmlDeclaration(bytes) {
  let prefix;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    prefix = new TextDecoder('utf-16le').decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    prefix = new TextDecoder('utf-16be').decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
  } else {
    prefix = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 1024))).toString('latin1');
  }
  const match = prefix.match(
    /<\?xml\b[^>]*\bencoding\s*=\s*(?:"([^"]+)"|'([^']+)')/i,
  );
  return match ? match[1] ?? match[2] : '';
}

function contentTypeCharset(contentType) {
  const match = String(contentType ?? '').match(
    /\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i,
  );
  return match ? match[1] ?? match[2] ?? match[3] : '';
}

export function decodeXmlBytes(input, contentType = '') {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const label = normalizeCharset(xmlDeclaration(bytes))
    || normalizeCharset(contentTypeCharset(contentType))
    || 'utf-8';

  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(`Kódování ${label} nelze přečíst: ${error.message}`);
  }
}

export function foldCzech(value) {
  return String(value)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function containsRoot(folded, pattern) {
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})`, 'u').test(folded);
}

function czechDatePrefix(title) {
  const suffix = '(?:\\s*[,|:–—-]\\s*|\\s+)';
  const numericDate = [
    new RegExp(`^\\d{1,2}\\.\\s*\\d{1,2}\\.\\s*\\d{4}(?:\\s+\\d{1,2}:\\d{2})?${suffix}`),
    new RegExp(`^\\d{4}-\\d{2}-\\d{2}(?:\\s+\\d{1,2}:\\d{2})?${suffix}`),
    new RegExp(`^\\d{1,2}\\.\\s*(?:ledna|února|března|dubna|května|června|července|srpna|září|října|listopadu|prosince)\\s+\\d{4}${suffix}`, 'i'),
  ];
  for (const pattern of numericDate) {
    if (pattern.test(title)) return title.replace(pattern, '');
  }
  return title;
}

export function cleanTitle(rawTitle, source = {}) {
  let title = textFromMarkup(rawTitle);
  if (source.id === 'csu') title = czechDatePrefix(title).replace(/\s+/g, ' ').trim();
  // MMR ve svém RSS usekává titulky přesně na 100 znacích, často uprostřed slova.
  if (source.id === 'mmr' && [...title].length >= 99 && !/[.!?…]$/u.test(title)) {
    title = `${title.replace(/\s+\S*$/u, '')}…`;
  }
  const length = [...title].length;
  if (length < 8 || length > 220) return null;
  return title;
}

function hostMatches(host, allowedHost) {
  return host === allowedHost || host.endsWith(`.${allowedHost}`);
}

function explicitPort(rawUrl) {
  const authority = String(rawUrl).match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i)?.[1];
  if (!authority) return false;
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  return /:\d+$/.test(hostPort);
}

export function normalizeArticleUrl(rawUrl, source) {
  const input = textFromMarkup(rawUrl);
  if (!input || explicitPort(input)) return null;

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }

  if (parsed.protocol === 'http:') parsed.protocol = 'https:';
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.port) return null;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const allowedHosts = (source.hosty ?? [])
    .map((value) => String(value).toLowerCase().replace(/\.$/, ''));
  if (!allowedHosts.some((allowed) => hostMatches(host, allowed))) return null;

  for (const key of [...parsed.searchParams.keys()]) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('utm_') || (hostMatches(host, 'mmr.gov.cz') && lowerKey === 'feed')) {
      parsed.searchParams.delete(key);
    }
  }

  const href = parsed.href;
  return parsed.search ? href : href.replace(/\?$/, '');
}

export function parseArticleDate(rawDate, now = new Date()) {
  const input = textFromMarkup(rawDate);
  if (!input) return null;
  const timestamp = Date.parse(input);
  if (!Number.isFinite(timestamp)) return null;

  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(nowMs) || timestamp > nowMs + DAY_MS) return null;
  return new Date(Math.min(timestamp, nowMs)).toISOString();
}

function hasBytWord(original) {
  const words = original.toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.some((word) => /^byt(?:|u|y|ů|em|ě|ech|ům|ov\p{L}*)$/iu.test(word));
}

export function isExcludedTitle(title) {
  const folded = foldCzech(title);
  if (containsRoot(folded, 'pozvank|zveme')) return true;
  if (containsRoot(folded, 'odstavk|vypad(?:ek|[ky])')) return true;
  if (/\((?:video|foto)\)/iu.test(title)) return true;
  if (containsRoot(folded, 'podcast|stavi(?:me)?\\s+na\\s+faktech')) return true;
  if (containsRoot(folded, 'pf\\s*(?:19|20)\\d{2}(?![\\p{L}\\p{N}])')) return true;
  return false;
}

export function isRelevantTitle(title) {
  if (isExcludedTitle(title)) return false;
  const folded = foldCzech(title);
  if (hasBytWord(title)) return true;

  const patterns = [
    'nemovit',
    'bydl',
    'hypote(?:k|c)',
    'naj(?:em|m)',
    'pronaj',
    'staveb',
    'stavenist',
    'vystavb',
    'uzemn\\p{L}*\\s+plan',
    'katastr',
    'pozemk',
    'rodinn\\p{L}*\\s+dum',
    'bytov\\p{L}*\\s+dum',
    'develop',
    'urokov\\p{L}*\\s+(?:saz|mir)',
    'inflac',
    'spotrebitelsk\\p{L}*\\s+cen',
    'realitn',
    'garaz',
  ];
  return patterns.some((pattern) => containsRoot(folded, pattern));
}

// Přísný výběr pro obecné kanály, kde je realit jen zlomek.
export function isStrictlyRealEstate(title) {
  if (isExcludedTitle(title)) return false;
  if (hasBytWord(title)) return true;
  return containsRoot(foldCzech(title), [
    'nemovit', 'bydlen', 'hypote(?:k|c)', 'realitn', 'katastr', 'developer',
    'pronaj(?:em|m)', 'najem(?:n[^\\s]*\\s+(?:byt|bydl|trh)|ne(?![\\p{L}])|nik)', 'najmy', 'stavebn\\p{L}*\\s+(?:zakon|rizen|urad|povolen|pozemk|sporen)',
    'novel\\p{L}*\\s+stavebn', 'stavebnictv', 'bytov\\p{L}*\\s+(?:dum|dom|vystavb|druzstv|krize|nouz)',
    'rodinn\\p{L}*\\s+(?:dum|dom)', 'stavebni\\p{L}*\\s+produkc', 'dan\\p{L}*\\s+z\\s+nemovit',
  ].join('|'));
}

// Širší výběr pro realitní rubriky: i kanceláře, haly, projekty a stavby.
export function isBroadlyRealEstate(title) {
  if (isExcludedTitle(title)) return false;
  return isRelevantTitle(title) || containsRoot(foldCzech(title), [
    'kancelar', 'budov', 'palac', 'obchodni\\p{L}*\\s+centr', 'retail', 'prumyslov', 'logisti', 'hal(?:a|y|u|ach)(?![\\p{L}])',
    'dum(?![\\p{L}])', 'dom(?:y|u|ech|em)(?![\\p{L}])', 'apartman', 'chat(?:a|y|u)(?![\\p{L}])', 'vil(?:a|y|u)(?![\\p{L}])',
    'ctvrt(?:i|e)?(?![\\p{L}\\s]*let)', 'brownfield', 'staveb', 'stavb', 'vlastnik', 'svj(?![\\p{L}])', 'kolej',
    'zastavb', 'prohlidk', 'm2(?![\\p{L}\\p{N}])', 'm²', 'rezidenc', 'podlazi', 'metr(?:y|u)?(?![\\p{L}])', 'architekt',
  ].join('|'));
}

function passesFilter(title, filter) {
  if (filter === 'prisne') return isStrictlyRealEstate(title);
  if (filter === 'reality') return isBroadlyRealEstate(title);
  if (filter === 'slova') return isRelevantTitle(title);
  return !isExcludedTitle(title);
}

export function classifyTopic(title) {
  const folded = foldCzech(title);
  const has = (pattern) => containsRoot(folded, pattern);
  if (has('hypote(?:k|c)|urokov\\p{L}*\\s+(?:saz|mir)|zakladni\\p{L}*\\s+urokov')) return 'Hypotéky a sazby';
  if (has('kancelar|obchodni\\p{L}*\\s+centr|retail|logisti|prumyslov|komercn|investic|investor|fond(?:u|y|um)?(?![\\p{L}])|palac|koupil|prodal|(?:75|\\d+)\\s*%\\s+pronajat')
    && !has('bytov|dostupn|najemn\\p{L}*\\s+bydl')) return 'Komerční a investice';
  if (has('naj(?:em|m)|pronaj')) return 'Nájem';
  if (has('zakon|novel|vyhlask|narizen|urad|ministr|mmr|digitalizac|statni\\s+sprav|dan(?:e|i|ove)?(?![\\p{L}])')) return 'Zákony a úřady';
  if (has('zdraz|zlevn')) return 'Ceny a trh';
  if (has('staveb|stavb|stavenist|stavi(?![\\p{L}])|postavi|vystavb|develop|rekonstrukc|zatepl|katastr|uzemn\\p{L}*\\s+plan|pozemk|zasitovan|dokonc|kolaudac')) return 'Stavba';
  return 'Ceny a trh';
}

export function parseFeed(xml, source, now = new Date()) {
  if (typeof xml !== 'string' || !/<(?:rss|feed)\b/i.test(xml)) {
    throw new Error('Vstup není RSS ani Atom.');
  }

  const articles = [];
  let skipped = 0;
  const itemPattern = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;

  for (const match of xml.matchAll(itemPattern)) {
    const block = articleFieldsOnly(match[2]);
    const title = cleanTitle(
      tagContent(block, ['title']),
      source,
    );
    const url = normalizeArticleUrl(feedLink(block), source);
    const datum = parseArticleDate(
      tagContent(block, ['pubDate', 'published', 'updated', 'dc:date', 'date']),
      now,
    );

    if (
      !title
      || !url
      || !datum
      || !passesFilter(title, source.filtr)
    ) {
      skipped += 1;
      continue;
    }

    articles.push({
      titulek: title,
      url,
      zdroj: source.nazev,
      datum,
      tema: classifyTopic(title),
    });
  }

  return { articles, skipped };
}

export function parseRobots(text) {
  const groups = [];
  let group = null;
  let groupHasRules = false;

  for (const rawLine of String(text).replace(/^\ufeff/, '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const separator = line.indexOf(':');
    if (separator < 1) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (field === 'user-agent') {
      if (!group || groupHasRules) {
        group = { agents: [], rules: [] };
        groups.push(group);
        groupHasRules = false;
      }
      group.agents.push(value.toLowerCase());
      continue;
    }

    if (!group || (field !== 'allow' && field !== 'disallow')) continue;
    groupHasRules = true;
    if (value) group.rules.push({ allow: field === 'allow', pattern: value });
  }

  return groups;
}

function rulesForAgent(groups, productToken) {
  const wanted = productToken.toLowerCase();
  const exact = groups.filter((group) => group.agents.some((agent) => {
    const token = agent.split(/[\/\s]/, 1)[0].replace(/\*$/, '');
    return token === wanted;
  }));
  if (exact.length > 0) return exact.flatMap((group) => group.rules);

  return groups
    .filter((group) => group.agents.includes('*'))
    .flatMap((group) => group.rules);
}

function robotsPatternMatches(pattern, pathAndQuery) {
  let expression = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*') {
      expression += '.*';
    } else if (character === '$' && index === pattern.length - 1) {
      expression += '$';
    } else {
      expression += escapeRegExp(character);
    }
  }
  return new RegExp(expression).test(pathAndQuery);
}

export function isAllowedByRobots(groups, url, productToken = 'AresZpravy') {
  let pathAndQuery = '/';
  try {
    const parsed = url instanceof URL ? url : new URL(url);
    pathAndQuery = `${parsed.pathname || '/'}${parsed.search}`;
  } catch {
    pathAndQuery = String(url).startsWith('/') ? String(url) : `/${url}`;
  }

  const matching = rulesForAgent(groups, productToken)
    .filter((rule) => robotsPatternMatches(rule.pattern, pathAndQuery));
  if (matching.length === 0) return true;

  matching.sort((left, right) => {
    if (right.pattern.length !== left.pattern.length) {
      return right.pattern.length - left.pattern.length;
    }
    return Number(right.allow) - Number(left.allow);
  });
  return matching[0].allow;
}

function looksLikeHtml(bytes, contentType = '') {
  if (String(contentType).toLowerCase().includes('text/html')) return true;
  const prefix = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 2048)))
    .toString('latin1')
    .replace(/^\ufeff/, '')
    .trimStart();
  return /^(?:<!doctype\s+html\b|<html\b)/i.test(prefix);
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) ?? '';
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return found ? String(headers[found]) : '';
}

async function cancelResponseBody(response) {
  try {
    await response.body?.cancel?.();
  } catch {
    // Uvolnění těla odpovědi nesmí zakrýt chybu přesměrování.
  }
}

export async function fetchLimited(
  urlString,
  {
    allowedHosts,
    fetchImpl = globalThis.fetch,
    timeoutMs = TIMEOUT_MS,
    maxBytes = MAX_RESPONSE_BYTES,
    maxRedirects = MAX_REDIRECTS,
  },
) {
  if (typeof fetchImpl !== 'function') throw new Error('Fetch není dostupný.');
  const normalizedAllowed = new Set(
    [...allowedHosts].map((host) => String(host).toLowerCase().replace(/\.$/, '')),
  );
  let current = new URL(urlString);
  let redirects = 0;

  while (true) {
    const currentHost = current.hostname.toLowerCase().replace(/\.$/, '');
    if (
      (current.protocol !== 'https:' && current.protocol !== 'http:')
      || current.username
      || current.password
      || current.port
      || ![...normalizedAllowed].some((host) => hostMatches(currentHost, host))
    ) {
      throw new Error(`Adresa není povolená: ${current.href}`);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(current.href, {
        headers: {
          'user-agent': USER_AGENT,
          accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/plain, */*;q=0.1',
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timeout);
      throw new Error(`Stažení selhalo: ${error.message}`);
    }

    const status = Number(response.status);
    const location = headerValue(response.headers, 'location');
    if (status >= 300 && status < 400) {
      clearTimeout(timeout);
      await cancelResponseBody(response);
      if (!location) throw new Error('Přesměrování bez cílové adresy.');
      if (redirects >= maxRedirects) throw new Error('Překročen limit přesměrování.');
      redirects += 1;
      try {
        current = new URL(location, current);
      } catch {
        throw new Error('Neplatná adresa přesměrování.');
      }
      continue;
    }

    if (status === 404 || status === 410) {
      clearTimeout(timeout);
      await cancelResponseBody(response);
      return { status, contentType: '', body: Buffer.alloc(0), url: current.href };
    }

    try {
      const contentType = headerValue(response.headers, 'content-type');
      const declaredLength = Number(headerValue(response.headers, 'content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        await cancelResponseBody(response);
        throw new Error(`Odpověď přesahuje ${maxBytes} bajtů.`);
      }

      if (!response.body) {
        return { status, contentType, body: Buffer.alloc(0), url: current.href };
      }

      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`Odpověď přesahuje ${maxBytes} bajtů.`);
        }
        chunks.push(Buffer.from(value));
      }
      return {
        status,
        contentType,
        body: Buffer.concat(chunks, total),
        url: current.href,
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function normalizeTitleForDedupe(title) {
  return foldCzech(title)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function kurzyArticleNumber(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!hostMatches(host, 'kurzy.cz') && !hostMatches(host, 'bydlet.cz')) return '';
    return parsed.pathname.match(/^\/(\d+)(?:-|$)/)?.[1] ?? '';
  } catch {
    return '';
  }
}

function urlKey(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return String(url);
  }
}

const NEAR_DUPLICATE_MS = 4 * DAY_MS;

function titleStems(title) {
  return new Set(normalizeTitleForDedupe(title)
    .replace(/(?<![\p{L}\p{N}])osmi?(?![\p{L}\p{N}])/gu, '8')
    .split(' ')
    .filter((word) => word.length >= 4 || /^\d+$/.test(word))
    .map((word) => word.slice(0, 5)));
}

// Skoro stejný titulek během pár dní bývá tatáž zpráva vydaná dvakrát.
export function areNearDuplicates(left, right) {
  if (Math.abs(Date.parse(left.datum) - Date.parse(right.datum)) > NEAR_DUPLICATE_MS) return false;
  const a = titleStems(left.titulek);
  const b = titleStems(right.titulek);
  if (Math.min(a.size, b.size) < 5) return false;
  const shared = [...a].filter((stem) => b.has(stem)).length;
  return shared / Math.max(a.size, b.size) >= 0.7;
}

export function dedupeArticles(articles) {
  const seenUrls = new Set();
  const seenTitles = new Set();
  const seenArticles = new Set();
  const result = [];

  for (const article of articles) {
    const canonicalUrl = urlKey(article.url);
    const normalizedTitle = normalizeTitleForDedupe(article.titulek);
    const articleNumber = kurzyArticleNumber(article.url);
    const articleKey = articleNumber ? `kurzy:${articleNumber}` : '';

    if (
      seenUrls.has(canonicalUrl)
      || (normalizedTitle && seenTitles.has(normalizedTitle))
      || (articleKey && seenArticles.has(articleKey))
      || result.some((kept) => areNearDuplicates(kept, article))
    ) {
      continue;
    }

    seenUrls.add(canonicalUrl);
    if (normalizedTitle) seenTitles.add(normalizedTitle);
    if (articleKey) seenArticles.add(articleKey);
    result.push(article);
  }

  return result;
}

function hiddenIdentityKeys(url) {
  const keys = new Set();
  if (!url) return keys;
  try {
    const parsed = new URL(String(url).trim());
    if (parsed.protocol === 'http:') parsed.protocol = 'https:';
    if (parsed.protocol !== 'https:') return keys;
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || (hostMatches(parsed.hostname.toLowerCase(), 'mmr.gov.cz') && lower === 'feed')) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.hash = '';
    keys.add(urlKey(parsed.href));
    const number = kurzyArticleNumber(parsed.href);
    if (number) keys.add(`kurzy:${number}`);
  } catch {
    keys.add(String(url));
  }
  return keys;
}

function buildHiddenKeys(urls) {
  const keys = new Set();
  for (const url of urls ?? []) {
    for (const key of hiddenIdentityKeys(url)) keys.add(key);
  }
  return keys;
}

function articleIsHidden(article, hiddenKeys) {
  if (hiddenKeys.size === 0) return false;
  if (hiddenKeys.has(urlKey(article.url))) return true;
  const number = kurzyArticleNumber(article.url);
  return Boolean(number && hiddenKeys.has(`kurzy:${number}`));
}

function candidateRank(article) {
  return {
    titulek: article.titulek,
    url: article.url,
    zdroj: article.zdroj,
    datum: article.datum,
    tema: article.tema,
  };
}

export function selectArticles(
  candidates,
  {
    now = new Date(),
    maxDni = 45,
    maxClanku = 120,
  } = {},
) {
  const nowMs = new Date(now).getTime();
  const oldest = nowMs - maxDni * DAY_MS;
  const ordered = candidates
    .map((article, index) => ({ ...article, __index: index }))
    .filter((article) => {
      const timestamp = Date.parse(article.datum);
      return Number.isFinite(timestamp) && timestamp >= oldest;
    })
    .sort((left, right) => {
      const byDate = Date.parse(right.datum) - Date.parse(left.datum);
      if (byDate !== 0) return byDate;
      const byFreshness = (right.__preferred ?? 0) - (left.__preferred ?? 0);
      if (byFreshness !== 0) return byFreshness;
      return left.__index - right.__index;
    });

  const unique = dedupeArticles(ordered);
  const sourceCount = new Set(unique.map((article) => article.zdroj)).size;
  const sourceLimit = sourceCount > 1
    ? Math.max(1, Math.floor(maxClanku * 0.8))
    : maxClanku;
  const perSource = new Map();
  const selected = [];

  for (const article of unique) {
    if (selected.length >= maxClanku) break;
    const count = perSource.get(article.zdroj) ?? 0;
    if (count >= sourceLimit) continue;
    perSource.set(article.zdroj, count + 1);
    selected.push(candidateRank(article));
  }

  return selected;
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function PragueParts(value, options) {
  const formatter = new Intl.DateTimeFormat('cs-CZ', {
    timeZone: 'Europe/Prague',
    ...options,
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(value))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );
  return parts;
}

function pragueDateKey(value) {
  const parts = PragueParts(value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function pragueDateLabel(value) {
  const formatter = new Intl.DateTimeFormat('cs-CZ', {
    timeZone: 'Europe/Prague',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
  return formatter.format(new Date(value)).replace(/\s+/g, ' ').trim();
}

function pragueTime(value) {
  const parts = PragueParts(value, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return `${parts.hour}:${parts.minute}`;
}

function pragueUpdatedAt(value) {
  const parts = PragueParts(value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return `${parts.day}. ${parts.month}. ${parts.year} ${parts.hour}:${parts.minute}`;
}

function articleCountLabel(count) {
  if (count === 1) return '1 článek';
  if (count >= 2 && count <= 4) return `${count} články`;
  return `${count} článků`;
}

function uniqueSources(configSources) {
  const seen = new Set();
  return (configSources ?? []).filter((source) => {
    if (seen.has(source.nazev)) return false;
    seen.add(source.nazev);
    return true;
  });
}

const PAGE_STYLE = String.raw`
:root{
  --paper:#f5f4ef;--card:#fff;--ink:#101018;--mut:#5d5b6b;--line:#dcdad2;
  --acc:#5236ff;--acc-soft:#ebe7ff;--night:#0b0a1a;
  --g:linear-gradient(135deg,#2f6bff 0%,#6a46ff 45%,#c13bff 100%);
  --g-ink:linear-gradient(135deg,#2862f2 0%,#5636e8 45%,#9227cc 100%);
  --serif:"Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif;
  --sans:-apple-system,"SF Pro Display","Segoe UI",system-ui,sans-serif;
  --r:28px;
}
*{box-sizing:border-box}
html{scroll-behavior:smooth;background:var(--paper)}
body{margin:0;background:var(--paper);color:var(--ink);font:17px/1.55 var(--sans);overflow-x:clip;-webkit-font-smoothing:antialiased}
[hidden]{display:none!important}
a{color:inherit;text-decoration:none}
img{display:block;max-width:100%}
button,input,select{font:inherit}
.wrap{width:min(100%,1240px);margin:0 auto;padding:0 clamp(18px,4vw,48px)}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
:focus-visible{outline:3px solid var(--acc);outline-offset:3px;border-radius:6px}

nav{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:30;display:flex;align-items:center;gap:6px;padding:7px 7px 7px 16px;background:#ffffffeb;backdrop-filter:blur(14px);border:1px solid var(--line);border-radius:999px;box-shadow:0 8px 30px #1010180f;max-width:calc(100vw - 24px)}
.brand{display:flex;align-items:center;gap:8px;font:800 16px var(--sans);letter-spacing:-.01em;margin-right:10px;white-space:nowrap}
.brand img{width:26px;height:26px}
nav .l{display:inline-flex;align-items:center;min-height:44px;padding:0 13px;border-radius:999px;font:500 14.5px var(--sans);color:var(--mut);white-space:nowrap}
nav .l:hover{background:#1010180a;color:var(--ink)}
nav .l[aria-current=page]{color:var(--ink);font-weight:750;background:var(--acc-soft)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 20px;border-radius:999px;font:650 15px var(--sans);border:1px solid transparent;cursor:pointer;white-space:nowrap;transition:transform .2s,background .2s,filter .2s}
.btn.k{background:var(--g-ink);color:#fff;border:0;box-shadow:0 10px 26px -8px #6a46ffaa}
.btn.k:hover{filter:brightness(.95)}
.btn.o{border-color:#d9d2ff;background:#fff;color:var(--ink)}
.btn.o:hover{background:var(--acc-soft)}
.btn:active{transform:scale(.97)}

.masthead{padding:clamp(108px,13vh,132px) 0 clamp(24px,3vw,36px)}
.masthead .wrap{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:24px 56px;align-items:end}
h1{margin:0;font:800 clamp(40px,5.6vw,72px)/1 var(--sans);letter-spacing:-.035em;text-wrap:balance}
.intro{max-width:720px;margin:14px 0 0;color:var(--mut);font-size:clamp(17px,1.5vw,20px);line-height:1.45;letter-spacing:-.01em}
.updated{align-self:end;margin:0 0 8px;padding:10px 15px;border:1px solid var(--line);border-radius:999px;background:#fff9;color:var(--mut);font-size:13px;white-space:nowrap}

.news-bar{border-top:1px solid var(--ink);border-bottom:1px solid var(--line);padding:20px 0}
.news-bar .wrap{display:flex;gap:18px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.result{min-height:24px;margin:0;color:var(--mut);font-size:14px}
.filters{display:flex;align-items:center;gap:12px 18px;flex-wrap:wrap;max-width:100%}
.topics{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.filter-label{display:block;margin:0 3px 0 0;color:var(--mut);font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
.topics [role=group]{display:flex;gap:8px;flex-wrap:wrap}
.topic{min-height:44px;padding:0 15px;border:1px solid var(--line);border-radius:999px;background:transparent;color:var(--mut);font-size:14px;font-weight:650;cursor:pointer;transition:background .2s,color .2s,border-color .2s}
.topic:hover{border-color:#aba5cb;background:#fff}
.topic[aria-pressed=true]{background:var(--ink);border-color:var(--ink);color:#fff}
.source-filter{display:flex;align-items:center;gap:8px}
.source-filter label{color:var(--mut);font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
.source-filter select{min-height:44px;min-width:180px;max-width:100%;padding:0 38px 0 16px;border:1px solid var(--line);border-radius:999px;appearance:none;background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' fill='none' stroke='%235d5b6b' stroke-width='2'%3E%3Cpath d='m1 1 5 5 5-5'/%3E%3C/svg%3E") no-repeat right 16px center;color:var(--ink);cursor:pointer}

.news{padding:clamp(8px,1.5vw,20px) 0 clamp(70px,10vw,130px)}
.days{max-width:1100px}
.day{display:grid;grid-template-columns:minmax(170px,230px) minmax(0,1fr);gap:clamp(24px,5vw,72px);padding:32px 0 42px;border-top:1px solid var(--ink)}
.day:first-child{border-top:0}
.day h2{margin:3px 0 0;font:400 clamp(21px,2vw,28px)/1.15 var(--serif);letter-spacing:-.025em}
.stories{min-width:0}
.story{border-top:1px solid var(--line)}
.story:first-child{border-top:0}
.story-link{position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 22px;align-items:start;min-height:88px;padding:22px 14px 22px 0;border-radius:0 16px 16px 0;transition:background .22s,padding .22s}
.story-link::before{content:"";position:absolute;left:-16px;top:18px;bottom:18px;width:3px;border-radius:3px;background:var(--g);opacity:0;transition:opacity .2s}
.story-link:hover{background:linear-gradient(90deg,#ebe7ff99,#ffffff33);padding-left:14px}
.story-link:hover::before{opacity:1}
.story-meta{grid-column:1;display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:var(--mut);font-size:12px;font-weight:650;line-height:1.4}
.story-meta .dot{color:#9692a7}
.story-title{grid-column:1;margin:0;font:750 clamp(19px,1.7vw,23px)/1.28 var(--sans);letter-spacing:-.015em;overflow-wrap:anywhere;text-wrap:balance}
.story.lead .story-title{font-size:clamp(24px,2.5vw,32px);line-height:1.18;letter-spacing:-.02em}
.out{grid-column:2;grid-row:1/3;align-self:center;display:grid;place-items:center;width:44px;height:44px;border:1px solid var(--line);border-radius:50%;color:var(--mut);font-size:21px;transition:transform .2s,color .2s,border-color .2s,background .2s}
.story-link:hover .out{transform:translate(3px,-3px);border-color:transparent;background:var(--g-ink);color:#fff}

.empty{margin:12px 0 0;padding:34px;border:1px solid var(--line);border-radius:var(--r);background:#fff}
.empty p{margin:0 0 16px;color:var(--mut)}
.show-more{margin:14px 0 0}
.no-js .empty button{display:none}

.sources{margin:0 auto clamp(44px,7vw,90px);padding:clamp(28px,5vw,64px);border:1px solid #d9d2ff;border-radius:calc(var(--r) + 8px);background:linear-gradient(135deg,#e9efff 0%,#efe8ff 50%,#fbe9ff 100%)}
.sources h2{margin:0;font:800 clamp(26px,3vw,38px)/1.1 var(--sans);letter-spacing:-.025em}
.sources-lead{max-width:680px;margin:14px 0 28px;color:var(--mut)}
.source-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));margin:0;padding:0;list-style:none;border-top:1px solid #b9b1df}
.source-item{min-width:0;padding:18px 20px 18px 0;border-bottom:1px solid #cfc8ec}
.source-item:nth-child(even){padding-left:20px;border-left:1px solid #cfc8ec}
.source-name{font-size:17px;font-weight:800}
.source-links{display:flex;gap:10px 16px;flex-wrap:wrap;margin-top:5px;color:var(--mut);font-size:13px}
.source-links a,.rights a,.page-footer a:hover{text-decoration:underline;text-underline-offset:3px}
.license{display:block;margin-top:7px;color:var(--mut);font-size:13px}
.rights{max-width:850px;margin:22px 0 0;padding-top:20px;border-top:1px solid #cfc8ec;font-size:14px;color:#403d54}
.page-footer{padding:0 0 48px;color:var(--mut);font-size:14px}
.page-footer .wrap{display:flex;align-items:center;justify-content:space-between;gap:16px 24px;flex-wrap:wrap}
.page-footer .brand{color:var(--ink)}
.footer-links{display:flex;gap:14px;flex-wrap:wrap}

@media (max-width:900px){
  nav .l:not([aria-current=page]){display:none}
  .masthead .wrap{grid-template-columns:1fr}
  .updated{justify-self:start;margin:0}
  .day{grid-template-columns:1fr;gap:18px}
}
@media (max-width:640px){
  body{font-size:16px}
  nav{left:12px;right:12px;transform:none;max-width:none;justify-content:space-between;padding-left:11px;gap:4px}
  nav .brand{font-size:0;gap:0;margin-right:0;flex:none}
  nav .brand img{width:30px;height:30px}
  nav .l{padding:0 8px;font-size:13px}
  nav .btn,nav .btn.o{padding:0 11px;font-size:13px}
  .masthead{padding-top:98px}
  .masthead .wrap{gap:18px}
  .news-bar .wrap{align-items:flex-start}
  .filters{align-items:flex-start}
  .topics{gap:8px}
  .topic{padding:0 12px;font-size:13px}
  .source-filter{width:100%}
  .source-filter select{flex:1;min-width:0}
  .day{padding:25px 0 32px}
  .story-link{padding:19px 4px 19px 0;gap:8px 10px}
  .story-link:hover{padding-left:8px}
  .story-link::before{left:-8px}
  .story-title{font-size:20px}
  .story.lead .story-title{font-size:23px}
  .source-list{grid-template-columns:1fr}
  .source-item,.source-item:nth-child(even){padding:17px 0;border-left:0}
  .sources{padding:26px 20px}
  .page-footer{padding-bottom:36px}
}
@media (max-width:365px){
  nav{gap:2px;padding-left:8px}
  nav .brand img{width:26px;height:26px}
  nav .l,nav .btn,nav .btn.o{padding-left:6px;padding-right:6px;font-size:12px}
  .wrap{padding-left:15px;padding-right:15px}
  .story-meta{font-size:11px}
}
@media (prefers-reduced-motion:reduce){
  html{scroll-behavior:auto}
  *,*::before,*::after{animation:none!important;transition:none!important}
}
`;

const PAGE_SCRIPT = String.raw`
(function () {
  document.documentElement.classList.remove('no-js');
  var filters = document.getElementById('filtr');
  var sourceSelect = document.getElementById('zdroj');
  var result = document.getElementById('pocet');
  var more = document.getElementById('dalsi');
  var empty = document.getElementById('prazdny');
  var noJsEmpty = document.getElementById('prazdny-bez-js');
  var reset = document.getElementById('zobrazit-vse');
  var topicButtons = Array.prototype.slice.call(document.querySelectorAll('[data-filtr-tema]'));
  var stories = Array.prototype.slice.call(document.querySelectorAll('.story'));
  var days = Array.prototype.slice.call(document.querySelectorAll('.day'));
  var state = { topic: '', source: '', limit: 30 };

  if (!filters || !sourceSelect || !result || !more) return;
  filters.hidden = false;
  if (noJsEmpty) noJsEmpty.hidden = true;

  function articlesLabel(count) {
    if (count === 1) return '1 článek';
    if (count >= 2 && count <= 4) return count + ' články';
    return count + ' článků';
  }

  function update(resetLimit) {
    if (resetLimit) state.limit = 30;
    var matched = 0;
    var shown = 0;

    stories.forEach(function (story) {
      var matchesTopic = !state.topic || story.getAttribute('data-tema') === state.topic;
      var matchesSource = !state.source || story.getAttribute('data-zdroj') === state.source;
      var matches = matchesTopic && matchesSource;
      if (matches) {
        var visible = matched < state.limit;
        story.hidden = !visible;
        story.classList.toggle('lead', visible && matched < 2);
        if (visible) shown += 1;
        matched += 1;
      } else {
        story.hidden = true;
        story.classList.remove('lead');
      }
    });

    days.forEach(function (day) {
      day.hidden = !day.querySelector('.story:not([hidden])');
    });

    result.textContent = articlesLabel(matched)
      + (shown < matched ? ', zobrazeno ' + shown : '');
    more.hidden = matched === 0 || shown >= matched;
    if (empty) empty.hidden = matched !== 0;
  }

  topicButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      state.topic = button.getAttribute('data-filtr-tema') || '';
      topicButtons.forEach(function (item) {
        item.setAttribute('aria-pressed', String(item === button));
      });
      update(true);
    });
  });

  sourceSelect.addEventListener('change', function () {
    state.source = sourceSelect.value;
    update(true);
  });

  more.addEventListener('click', function () {
    state.limit += 30;
    update(false);
  });

  if (reset) {
    reset.addEventListener('click', function () {
      state = { topic: '', source: '', limit: 30 };
      sourceSelect.value = '';
      topicButtons.forEach(function (item) {
        item.setAttribute('aria-pressed', String(item.getAttribute('data-filtr-tema') === ''));
      });
      update(false);
    });
  }

  update(false);
}());
`;

function renderStory(article, index) {
  const source = escapeHtml(article.zdroj);
  const topic = escapeHtml(article.tema);
  const title = escapeHtml(article.titulek);
  const url = escapeHtml(article.url);
  const date = new Date(article.datum);
  const dateTime = escapeHtml(date.toISOString());
  const time = pragueTime(date);
  const lead = index < 2 ? ' lead' : '';
  return `<article class="story${lead}" data-tema="${topic}" data-zdroj="${source}">
<a class="story-link" href="${url}" target="_blank" rel="noopener">
<span class="story-meta"><span>${source}</span><span class="dot" aria-hidden="true">·</span><span>${topic}</span>${time === '00:00' ? '' : `<span class="dot" aria-hidden="true">·</span><time datetime="${dateTime}">${time}</time>`}</span>
<h3 class="story-title">${title}</h3>
<span class="out" aria-hidden="true">↗</span>
<span class="sr-only">Otevře se na webu ${source}.</span>
</a>
</article>`;
}

function renderDays(articles) {
  if (articles.length === 0) return '';
  const groups = [];
  for (const article of articles) {
    const key = pragueDateKey(article.datum);
    let group = groups.at(-1);
    if (!group || group.key !== key) {
      group = { key, datum: article.datum, articles: [] };
      groups.push(group);
    }
    group.articles.push(article);
  }

  let storyIndex = 0;
  return groups.map((group) => {
    const heading = escapeHtml(pragueDateLabel(group.datum));
    const stories = group.articles.map((article) => {
      const rendered = renderStory(article, storyIndex);
      storyIndex += 1;
      return rendered;
    }).join('\n');
    return `<section class="day" aria-labelledby="den-${group.key}">
<div><h2 id="den-${group.key}">${heading}</h2></div>
<div class="stories">
${stories}
</div>
</section>`;
  }).join('\n');
}

function renderSourceList(configSources) {
  return uniqueSources(configSources).map((source) => {
    const name = escapeHtml(source.nazev);
    const web = escapeHtml(source.web);
    const conditions = escapeHtml(source.podminky);
    const links = [
      `<a href="${web}" target="_blank" rel="noopener">${name}</a>`,
      `<a href="${conditions}" target="_blank" rel="noopener">Podmínky</a>`,
    ].join('');
    let license = '';
    if (source.licence && source.licenceUrl) {
      license = `<span class="license">Titulky: ${name}, licence <a href="${escapeHtml(source.licenceUrl)}" target="_blank" rel="noopener">${escapeHtml(source.licence)}</a></span>`;
    }
    return `<li class="source-item">
<div class="source-name">${name}</div>
<div class="source-links">${links}</div>
${license}
</li>`;
  }).join('\n');
}

export function renderPage(state, config) {
  const articles = Array.isArray(state.clanky) ? state.clanky : [];
  const configSources = Array.isArray(config.zdroje) ? config.zdroje : [];
  const sourceNames = uniqueSources(configSources).map((source) => source.nazev);
  const updated = pragueUpdatedAt(state.aktualizovano);
  const title = 'Realitní zprávy | AI Bot Ares';
  const description = 'Přehled článků o bydlení, hypotékách a stavění na jednom místě. Kliknutím přejdete přímo k vydavateli.';
  const resultText = articleCountLabel(articles.length);
  const topicButtons = [
    '<button class="topic" type="button" data-filtr-tema="" aria-pressed="true">Vše</button>',
    ...TOPICS.map((topic) => `<button class="topic" type="button" data-filtr-tema="${escapeHtml(topic)}" aria-pressed="false">${escapeHtml(topic)}</button>`),
  ].join('\n');
  const sourceOptions = sourceNames.map(
    (source) => `<option value="${escapeHtml(source)}">${escapeHtml(source)}</option>`,
  ).join('');
  const stories = renderDays(articles);
  const staticEmpty = articles.length === 0
    ? '<p class="empty-fallback" id="prazdny-bez-js">Zatím tu nejsou žádné články.</p>'
    : '';

  return `<!DOCTYPE html>
<html lang="cs" class="no-js">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="logo.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="apple-touch-icon.png">
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="https://aibotares.cz/zpravy.html">
<meta property="og:type" content="website">
<meta property="og:site_name" content="AI Bot Ares">
<meta property="og:url" content="https://aibotares.cz/zpravy.html">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:image" content="https://aibotares.cz/og-image.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="AI Bot Ares">
<meta property="og:locale" content="cs_CZ">
<meta name="twitter:card" content="summary_large_image">
<style>${PAGE_STYLE}</style>
</head>
<body>

<nav aria-label="Hlavní">
 <a class="brand" href="index.html"><img src="logo.svg" alt="">AI Bot Ares</a>
 <a class="l" href="vstup.html#funkce">Funkce</a>
 <a class="l" href="zpravy.html" aria-current="page">Zprávy</a>
 <a class="l" href="vstup.html#pro-koho">Pro koho</a>
 <a class="btn o" href="vstup.html">Přihlásit se</a>
 <a class="btn k" href="vstup.html#registrace">Registrace</a>
</nav>

<header class="masthead">
 <div class="wrap">
  <div>
   <h1>Realitní zprávy</h1>
   <p class="intro">${escapeHtml(description)}</p>
  </div>
  <p class="updated">Aktualizováno ${escapeHtml(updated)}</p>
 </div>
</header>

<section class="news-bar" aria-label="Filtry a počet článků">
 <div class="wrap">
  <form class="filters" id="filtr" aria-label="Filtrovat články" hidden>
   <div class="topics">
    <span class="filter-label" id="tema-ovladani">Téma</span>
    <div role="group" aria-labelledby="tema-ovladani">
     ${topicButtons}
    </div>
   </div>
   <div class="source-filter">
    <label for="zdroj">Zdroj</label>
    <select id="zdroj">
     <option value="">Všechny zdroje</option>
     ${sourceOptions}
    </select>
   </div>
  </form>
  <p class="result" id="pocet" aria-live="polite">${resultText}</p>
 </div>
</section>

<main class="news">
 <div class="wrap">
  <div class="days">
${stories}
  </div>
  <div class="empty" id="prazdny" hidden>
   <p>Tomuto výběru zatím neodpovídá žádný článek.</p>
   <button class="btn o" id="zobrazit-vse" type="button">Zobrazit vše</button>
  </div>
  ${staticEmpty}
  <button class="btn k show-more" id="dalsi" type="button" hidden>Zobrazit další</button>
 </div>
</main>

<section class="sources" id="zdroje" aria-labelledby="zdroje-nadpis">
 <div class="wrap">
  <h2 id="zdroje-nadpis">Odkud články jsou</h2>
  <p class="sources-lead">Vybrali jsme jen zdroje, které zveřejňují titulky k odebírání. Vždy odkazujeme na původní článek u vydavatele.</p>
  <ul class="source-list">
${renderSourceList(configSources)}
  </ul>
  <p class="rights">Články patří svým vydavatelům. My zobrazujeme jen titulek a odkaz. Jste vydavatel a nechcete tu být? <a href="vstup.html#kontakt">Napište nám</a> a zdroj odebereme.</p>
  <p class="rights">Výběr článků je automatický. Za obsah článků odpovídá vydavatel.</p>
 </div>
</section>

<footer class="page-footer">
 <div class="wrap">
  <a class="brand" href="index.html"><img src="logo.svg" alt="">AI Bot Ares</a>
  <div class="footer-links">
   <a href="vstup.html#kontakt">Kontakt</a>
   <a href="zasady-ochrany-osobnich-udaju.html">Ochrana osobních údajů</a>
   <a href="obchodni-podminky.html">Obchodní podmínky</a>
  </div>
  <span>© 2026 aibotares.cz</span>
 </div>
</footer>

<script>${PAGE_SCRIPT}</script>
</body>
</html>
`;
}

function robotsFromBytes(bytes) {
  if (looksLikeHtml(bytes)) {
    return { ok: false, error: 'Místo robots.txt přišlo HTML.' };
  }
  return {
    ok: true,
    groups: parseRobots(Buffer.from(bytes).toString('utf8')),
  };
}

async function getSampleRobots(sampleDir, rssUrl) {
  const filename = path.join(sampleDir, `robots-${rssUrl.hostname}.txt`);
  try {
    const bytes = await fs.readFile(filename);
    return robotsFromBytes(bytes);
  } catch (error) {
    return { ok: false, error: `robots.txt není k dispozici: ${error.message}` };
  }
}

async function getNetworkRobots(rssUrl, allowedHosts, fetchImpl) {
  const robotsUrl = new URL('/robots.txt', rssUrl.origin);
  try {
    const response = await fetchLimited(robotsUrl.href, { allowedHosts, fetchImpl });
    if (response.status === 404 || response.status === 410) {
      return { ok: true, groups: [] };
    }
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, error: `robots.txt vrátil HTTP ${response.status}.` };
    }
    return robotsFromBytes(response.body);
  } catch (error) {
    return { ok: false, error: `robots.txt nelze načíst: ${error.message}` };
  }
}

async function readSampleFeed(sampleDir, source, now) {
  const filename = SAMPLE_FILES[source.id];
  if (!filename) return { ok: false, error: `Vzorek pro ${source.id} není namapovaný.` };
  try {
    const bytes = await fs.readFile(path.join(sampleDir, filename));
    if (looksLikeHtml(bytes)) return { ok: false, error: 'Místo RSS přišlo HTML.' };
    const xml = decodeXmlBytes(bytes);
    const parsed = parseFeed(xml, source, now);
    return { ok: true, ...parsed };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function readNetworkFeed(source, now, allowedHosts, fetchImpl) {
  try {
    const response = await fetchLimited(source.rss, { allowedHosts, fetchImpl });
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, error: `RSS vrátil HTTP ${response.status}.` };
    }
    if (looksLikeHtml(response.body, response.contentType)) {
      return { ok: false, error: 'Místo RSS přišlo HTML.' };
    }
    const xml = decodeXmlBytes(response.body, response.contentType);
    const parsed = parseFeed(xml, source, now);
    return { ok: true, ...parsed };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function sourceByName(configSources) {
  const result = new Map();
  const byId = new Map();
  for (const source of configSources) {
    if (!result.has(source.nazev)) result.set(source.nazev, source);
    byId.set(source.id, source);
  }
  return { result, byId };
}

function sanitizeStoredArticle(raw, source, now, applyFilter, filters = [source.filtr]) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanTitle(raw.titulek, source);
  const url = normalizeArticleUrl(raw.url, source);
  const date = parseArticleDate(raw.datum, now);
  if (!title || !url || !date) return null;
  if (applyFilter && !filters.some((filter) => passesFilter(title, filter))) return null;
  return {
    titulek: title,
    url,
    zdroj: source.nazev,
    datum: date,
    tema: classifyTopic(title),
  };
}

function sanitizeManualArticle(raw, sources, now) {
  if (!raw || typeof raw !== 'object') return null;
  const source = sources.result.get(raw.zdroj) ?? sources.byId.get(raw.zdroj);
  if (!source) return null;
  const article = sanitizeStoredArticle(raw, source, now, false);
  return article ? { ...article, __preferred: 1 } : null;
}

async function readState(filename) {
  try {
    const value = JSON.parse(await fs.readFile(filename, 'utf8'));
    if (!value || typeof value !== 'object') throw new Error('Stav nemá správný tvar.');
    return {
      aktualizovano: typeof value.aktualizovano === 'string' ? value.aktualizovano : null,
      clanky: Array.isArray(value.clanky) ? value.clanky : [],
    };
  } catch (error) {
    if (error.code === 'ENOENT') return { aktualizovano: null, clanky: [] };
    throw error;
  }
}

export async function atomicWrite(filename, contents) {
  const directory = path.dirname(filename);
  const temporary = path.join(
    directory,
    `.${path.basename(filename)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    await fs.writeFile(temporary, contents, 'utf8');
    await fs.rename(temporary, filename);
  } finally {
    try {
      await fs.unlink(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function exists(filename) {
  try {
    await fs.access(filename);
    return true;
  } catch {
    return false;
  }
}

function sameArticleList(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function runBuild(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? SCRIPT_DIR);
  const configPath = path.join(rootDir, 'zdroje.json');
  const statePath = path.join(rootDir, 'clanky.json');
  const outputPath = path.resolve(rootDir, '..', 'zpravy.html');
  const sampleDir = options.vzorkyDir ? path.resolve(options.vzorkyDir) : '';
  const nowDate = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  if (!Number.isFinite(nowDate.getTime())) throw new Error('Čas není platný.');

  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  if (!Array.isArray(config.zdroje)) throw new Error('V konfiguraci chybí pole zdroje.');
  const previous = await readState(statePath);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const robotsCache = new Map();
  const loadedSourceIds = [];
  const failedSources = [];
  const parsedCandidates = [];

  for (const source of config.zdroje) {
    let rssUrl;
    try {
      rssUrl = new URL(source.rss);
    } catch {
      failedSources.push({ id: source.id, error: 'RSS nemá platnou adresu.' });
      continue;
    }

    const allowedHosts = new Set([
      ...(source.hosty ?? []),
      rssUrl.hostname,
    ].map((host) => String(host).toLowerCase().replace(/\.$/, '')));
    const robotsKey = rssUrl.origin;
    let robots = robotsCache.get(robotsKey);
    if (!robots) {
      robots = sampleDir
        ? await getSampleRobots(sampleDir, rssUrl)
        : await getNetworkRobots(rssUrl, allowedHosts, fetchImpl);
      robotsCache.set(robotsKey, robots);
    }
    if (!robots.ok) {
      failedSources.push({ id: source.id, error: robots.error });
      continue;
    }
    if (!isAllowedByRobots(robots.groups, rssUrl)) {
      failedSources.push({ id: source.id, error: 'RSS blokuje robots.txt.' });
      continue;
    }

    const loaded = sampleDir
      ? await readSampleFeed(sampleDir, source, nowDate)
      : await readNetworkFeed(source, nowDate, allowedHosts, fetchImpl);
    if (!loaded.ok) {
      failedSources.push({ id: source.id, error: loaded.error });
      continue;
    }

    loadedSourceIds.push(source.id);
    for (const article of loaded.articles) {
      parsedCandidates.push({ ...article, __preferred: 1 });
    }
  }

  if (loadedSourceIds.length === 0) {
    return {
      exitCode: 1,
      written: false,
      loadedSourceIds,
      failedSources,
      articles: previous.clanky,
      state: previous,
    };
  }

  const sources = sourceByName(config.zdroje);
  const hiddenKeys = buildHiddenKeys(config.skryte);
  const candidates = [];

  for (const raw of previous.clanky) {
    const source = sources.result.get(raw?.zdroj);
    if (!source) continue;
    // Kanály drží jen posledních pár desítek zpráv, starší si proto pamatujeme do maxDni.
    const filters = config.zdroje.filter((item) => item.nazev === source.nazev).map((item) => item.filtr);
    const article = sanitizeStoredArticle(raw, source, nowDate, true, filters);
    if (article && !articleIsHidden(article, hiddenKeys)) {
      candidates.push({ ...article, __preferred: 0 });
    }
  }

  for (const article of parsedCandidates) {
    if (!articleIsHidden(article, hiddenKeys)) candidates.push(article);
  }

  for (const raw of Array.isArray(config.rucne) ? config.rucne : []) {
    const article = sanitizeManualArticle(raw, sources, nowDate);
    if (article && !articleIsHidden(article, hiddenKeys)) candidates.push(article);
  }

  const selected = selectArticles(candidates, {
    now: nowDate,
    maxDni: Number(config.maxDni),
    maxClanku: Number(config.maxClanku),
  });
  const unchanged = sameArticleList(previous.clanky, selected);
  const htmlAlreadyExists = await exists(outputPath);

  if (unchanged && htmlAlreadyExists) {
    return {
      exitCode: 0,
      written: false,
      loadedSourceIds,
      failedSources,
      articles: selected,
      state: previous,
    };
  }

  const nextState = unchanged
    ? { aktualizovano: previous.aktualizovano ?? nowDate.toISOString(), clanky: selected }
    : { aktualizovano: nowDate.toISOString(), clanky: selected };
  const html = renderPage(nextState, config);

  if (!unchanged || !htmlAlreadyExists) {
    await atomicWrite(outputPath, html);
  }
  if (!unchanged) {
    await atomicWrite(statePath, `${JSON.stringify(nextState, null, 2)}\n`);
  }

  return {
    exitCode: 0,
    written: true,
    loadedSourceIds,
    failedSources,
    articles: selected,
    state: nextState,
  };
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--vzorky') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('Za --vzorky chybí složka.');
      options.vzorkyDir = path.resolve(value);
      index += 1;
    } else if (argument.startsWith('--vzorky=')) {
      const value = argument.slice('--vzorky='.length);
      if (!value) throw new Error('Za --vzorky= chybí složka.');
      options.vzorkyDir = path.resolve(value);
    } else if (argument === '--ted') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('Za --ted chybí čas.');
      options.now = new Date(value);
      index += 1;
    } else if (argument.startsWith('--ted=')) {
      options.now = new Date(argument.slice('--ted='.length));
    } else {
      throw new Error(`Neznámá volba: ${argument}`);
    }
  }
  if (options.now && !Number.isFinite(options.now.getTime())) {
    throw new Error('Hodnota --ted není platný čas ISO.');
  }
  return options;
}

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  try {
    const options = parseArguments(argv);
    const result = await runBuild({ ...options, ...dependencies });
    for (const failed of result.failedSources) {
      (dependencies.error ?? console.error)(`Zdroj ${failed.id} přeskočen: ${failed.error}`);
    }
    if (result.exitCode !== 0) {
      (dependencies.error ?? console.error)('Nepodařilo se načíst žádný zdroj. Stávající výstup zůstal beze změny.');
      return 1;
    }
    return 0;
  } catch (error) {
    (dependencies.error ?? console.error)(error.message);
    return 1;
  }
}

const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
