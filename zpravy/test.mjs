import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  areNearDuplicates,
  cleanTitle,
  isBroadlyRealEstate,
  isStrictlyRealEstate,
  classifyTopic,
  decodeXmlBytes,
  dedupeArticles,
  fetchLimited,
  isAllowedByRobots,
  isExcludedTitle,
  isRelevantTitle,
  normalizeArticleUrl,
  parseArticleDate,
  parseFeed,
  parseRobots,
  renderPage,
  runBuild,
  selectArticles,
  USER_AGENT,
} from './sestav.mjs';

const NOW = new Date('2026-12-27T12:00:00.000Z');

const WIN_1250 = {
  'á': 0xe1,
  'Á': 0xc1,
  'č': 0xe8,
  'Č': 0xc8,
  'ď': 0xef,
  'Ď': 0xcf,
  'é': 0xe9,
  'É': 0xc9,
  'ě': 0xec,
  'Ě': 0xcc,
  'í': 0xed,
  'Í': 0xcd,
  'ň': 0xf2,
  'Ň': 0xd2,
  'ó': 0xf3,
  'Ó': 0xd3,
  'ř': 0xf8,
  'Ř': 0xd8,
  'š': 0x9a,
  'Š': 0x8a,
  'ť': 0x9d,
  'Ť': 0x8d,
  'ú': 0xfa,
  'Ú': 0xda,
  'ů': 0xf9,
  'Ů': 0xd9,
  'ý': 0xfd,
  'Ý': 0xdd,
  'ž': 0x9e,
  'Ž': 0x8e,
};

function encodeWindows1250(value) {
  return Buffer.from([...value].map((character) => {
    if (Object.hasOwn(WIN_1250, character)) return WIN_1250[character];
    const code = character.codePointAt(0);
    if (code > 0x7f) throw new Error(`Testovací znak ${character} chybí v mapě.`);
    return code;
  }));
}

function rssItem({
  title,
  link,
  date = 'Sun, 27 Dec 2026 10:00:00 GMT',
  description = 'TAJNÝ POPIS, KTERÝ SE NESMÍ ZOBRAZIT',
  extra = '',
}) {
  return `<item>
<title>${title}</title>
<link>${link}</link>
<pubDate>${date}</pubDate>
<description>${description}</description>
<enclosure url="https://example.cz/MARKER_OBRAZKU.jpg" type="image/jpeg"/>
${extra}
</item>`;
}

function feed(items) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Testovací feed</title>
${items.join('\n')}
</channel></rss>`;
}

function testSource(overrides = {}) {
  return {
    id: 'test',
    nazev: 'Testovací zdroj',
    web: 'https://example.cz/',
    rss: 'https://www.example.cz/rss.xml',
    hosty: ['example.cz'],
    filtr: 'vse',
    licence: '',
    licenceUrl: '',
    podminky: 'https://www.example.cz/podminky',
    overeno: '2026-12-27',
    ...overrides,
  };
}

async function temporaryProject(t, {
  sources,
  feeds,
  robots = {},
  state,
  page = '<!doctype html><title>STARÁ STRÁNKA</title>',
  extraConfig = {},
}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-zpravy-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const site = path.join(directory, 'site');
  const rootDir = path.join(site, 'zpravy');
  const sampleDir = path.join(directory, 'vzorky');
  await fs.mkdir(rootDir, { recursive: true });
  await fs.mkdir(sampleDir, { recursive: true });
  const config = {
    zdroje: sources,
    skryte: [],
    rucne: [],
    maxDni: 45,
    maxClanku: 120,
    ...extraConfig,
  };
  await fs.writeFile(path.join(rootDir, 'zdroje.json'), JSON.stringify(config));
  if (state !== undefined) {
    await fs.writeFile(
      path.join(rootDir, 'clanky.json'),
      typeof state === 'string' ? state : JSON.stringify(state),
    );
  }
  await fs.writeFile(path.join(site, 'zpravy.html'), page);
  for (const [filename, contents] of Object.entries(feeds)) {
    await fs.writeFile(path.join(sampleDir, filename), contents);
  }
  for (const [host, contents] of Object.entries(robots)) {
    await fs.writeFile(path.join(sampleDir, `robots-${host}.txt`), contents);
  }
  return {
    directory,
    site,
    rootDir,
    sampleDir,
    statePath: path.join(rootDir, 'clanky.json'),
    pagePath: path.join(site, 'zpravy.html'),
  };
}

test('dekóduje Windows-1250 podle XML hlavičky i podle Content-Type', () => {
  const xml = `<?xml version="1.0" encoding="windows-1250"?><rss><channel><title>Český trh</title></channel></rss>`;
  const bytes = encodeWindows1250(xml);
  assert.match(decodeXmlBytes(bytes), /Český trh/);

  const withoutHeader = `<?xml version="1.0"?><rss><channel><title>Řádný výběr</title></channel></rss>`;
  assert.match(
    decodeXmlBytes(encodeWindows1250(withoutHeader), 'application/xml; charset=windows-1250'),
    /Řádný výběr/,
  );
});

test('u ČSÚ odstraní jen počáteční datum a titulek jinak nemění', () => {
  assert.equal(
    cleanTitle('27. 12. 2026 – Stavebnictví zůstává silné', { id: 'csu' }),
    'Stavebnictví zůstává silné',
  );
  assert.equal(
    cleanTitle('27. prosince 2026 Stavebnictví zůstává silné', { id: 'csu' }),
    'Stavebnictví zůstává silné',
  );
  assert.equal(
    cleanTitle('27. 12. 2026 – Stavebnictví zůstává silné', { id: 'cnb' }),
    '27. 12. 2026 – Stavebnictví zůstává silné',
  );
});

test('čte CDATA, dvojitě kódované a číselné entity a ignoruje popis i obrázky', () => {
  const xml = feed([
    rssItem({
      title: 'A &amp;amp; B, &amp;#269;eský &lt;b&gt;test&lt;/b&gt;',
      link: 'http://www.example.cz/clanek?utm_source=test&amp;utm_medium=mail&amp;zachovat=1',
    }),
    rssItem({
      title: '<![CDATA[<i>CDATA</i> &amp; značka]]>',
      link: 'https://www.example.cz/dalsi',
      date: '2026-12-27T11:00:00Z',
      extra: '<dc:date>2026-12-27T11:00:00Z</dc:date><media:content url="https://example.cz/FOTOGRAFIE.jpg"/>',
    }),
    `<item>
<image><title>Titulek obrázku, který se nesmí použít</title></image>
<link>https://www.example.cz/obrazek</link>
<pubDate>Sun, 27 Dec 2026 09:00:00 GMT</pubDate>
<description>POPIS_JEN_S_OBRAZKEM</description>
</item>`,
  ]);
  const parsed = parseFeed(xml, testSource(), NOW);

  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.articles.length, 2);
  assert.equal(parsed.articles[0].titulek, 'A & B, český test');
  assert.equal(parsed.articles[0].url, 'https://www.example.cz/clanek?zachovat=1');
  assert.equal(parsed.articles[1].titulek, 'CDATA & značka');
  assert.equal('popis' in parsed.articles[0], false);
  assert.equal(JSON.stringify(parsed).includes('TAJNÝ POPIS'), false);
  assert.equal(JSON.stringify(parsed).includes('MARKER_OBRAZKU'), false);
  assert.equal(JSON.stringify(parsed).includes('FOTOGRAFIE'), false);
  assert.equal(JSON.stringify(parsed).includes('Titulek obrázku'), false);
  assert.equal(JSON.stringify(parsed).includes('POPIS_JEN_S_OBRAZKEM'), false);
});

test('podporuje Atom včetně href odkazu a published data', () => {
  const atom = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Test</title>
  <entry>
    <title type="html">Atom &amp;amp; nemovitosti</title>
    <link rel="alternate" href="https://www.example.cz/atom?utm_campaign=x&amp;zdroj=feed"/>
    <published>2026-12-27T09:30:00Z</published>
    <description>SKRYTÝ_TEXT_ATOMU</description>
  </entry>
</feed>`;
  const parsed = parseFeed(atom, testSource(), NOW);
  assert.equal(parsed.articles.length, 1);
  assert.equal(parsed.articles[0].titulek, 'Atom & nemovitosti');
  assert.equal(parsed.articles[0].url, 'https://www.example.cz/atom?zdroj=feed');
  assert.equal(JSON.stringify(parsed).includes('SKRYTÝ_TEXT_ATOMU'), false);
});

test('odstraní značky z XSS titulku a bezpečně jej escapuje při renderu', () => {
  const title = '&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt; Citace &quot;A&quot; &amp; bezpečí';
  const xml = feed([rssItem({ title, link: 'https://www.example.cz/xss' })]);
  const parsed = parseFeed(xml, testSource(), NOW);
  assert.equal(parsed.articles[0].titulek, 'alert(2) Citace "A" & bezpečí');

  const state = {
    aktualizovano: NOW.toISOString(),
    clanky: parsed.articles,
  };
  const page = renderPage(state, {
    zdroje: [testSource({ nazev: 'Test & zdroj' })],
  });
  assert.equal(page.includes('<img src=x'), false);
  assert.equal(page.includes('<script>alert(2)'), false);
  assert.match(page, /Citace &quot;A&quot; &amp; bezpečí/);
  assert.match(page, /target="_blank" rel="noopener"/);
});

test('přijme jen HTTPS adresy povolených hostů a vyčistí sledovací parametry', () => {
  const source = testSource({ hosty: ['example.cz', 'byty.example'] });
  assert.equal(
    normalizeArticleUrl('http://vstup.example.cz/a?utm_source=x&ok=1&utm_medium=y#cast', source),
    'https://vstup.example.cz/a?ok=1#cast',
  );
  assert.equal(normalizeArticleUrl('https://evil-example.cz/a', source), null);
  assert.equal(normalizeArticleUrl('https://example.cz.evil.test/a', source), null);
  assert.equal(normalizeArticleUrl('https://u:p@example.cz/a', source), null);
  assert.equal(normalizeArticleUrl('https://example.cz:443/a', source), null);
  assert.equal(normalizeArticleUrl('javascript:alert(1)', source), null);
  assert.equal(normalizeArticleUrl('ftp://example.cz/a', source), null);

  const mmr = testSource({
    hosty: ['mmr.gov.cz'],
    rss: 'https://mmr.gov.cz/rss',
  });
  assert.equal(
    normalizeArticleUrl('https://mmr.gov.cz/clanek?feed=Novinky&utm_source=x&jiny=2', mmr),
    'https://mmr.gov.cz/clanek?jiny=2',
  );
  const other = testSource({ hosty: ['other.cz'], rss: 'https://other.cz/rss' });
  assert.equal(
    normalizeArticleUrl('https://other.cz/clanek?feed=zachovat', other),
    'https://other.cz/clanek?feed=zachovat',
  );
});

test('validuje datum, ořízne blízkou budoucnost a odmítne budoucnost nad jeden den', () => {
  assert.equal(parseArticleDate('neplatné datum', NOW), null);
  assert.equal(
    parseArticleDate('Mon, 28 Dec 2026 11:00:00 GMT', NOW),
    NOW.toISOString(),
  );
  assert.equal(parseArticleDate('Mon, 28 Dec 2026 12:00:01 GMT', NOW), null);
  assert.equal(
    parseArticleDate('Sun, 27 Dec 2026 10:00:00 GMT', NOW),
    '2026-12-27T10:00:00.000Z',
  );
});

test('robots respektuje skupinu AresZpravy, hvězdičku, konec adresy, délku a shodu Allow', () => {
  const groups = parseRobots(`
User-agent: *
Disallow: /

User-agent: AresZpravy
Disallow: /soukrome
Disallow: /*.tajne$
Allow: /soukrome/verejne
`);
  assert.equal(isAllowedByRobots(groups, 'https://example.cz/rss.xml'), true);
  assert.equal(isAllowedByRobots(groups, 'https://example.cz/soukrome/a'), false);
  assert.equal(isAllowedByRobots(groups, 'https://example.cz/soukrome/verejne/a'), true);
  assert.equal(isAllowedByRobots(groups, 'https://example.cz/x.tajne'), false);
  assert.equal(isAllowedByRobots(groups, 'https://example.cz/x.tajne/konec'), true);
  assert.equal(isAllowedByRobots(groups, 'https://example.cz/rss.xml', 'JinýBot'), false);

  const tie = parseRobots('User-agent: AresZpravy\nDisallow: /stejne\nAllow: /stejne');
  assert.equal(isAllowedByRobots(tie, 'https://example.cz/stejne'), true);
  const empty = parseRobots('User-agent: *\nDisallow:');
  assert.equal(isAllowedByRobots(empty, 'https://example.cz/cokoli'), true);
});

test('stažení dodrží User-Agent, velikost, timeout a přesměrování jen v povolených hostech', async () => {
  const calls = [];
  const redirectingFetch = async (url, options) => {
    calls.push({ url, userAgent: options.headers['user-agent'] });
    if (url === 'https://a.example.cz/start') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://b.example.cz/cil' },
      });
    }
    return new Response('obsah', { status: 200 });
  };
  const followed = await fetchLimited('https://a.example.cz/start', {
    allowedHosts: ['a.example.cz', 'b.example.cz'],
    fetchImpl: redirectingFetch,
  });
  assert.equal(followed.status, 200);
  assert.equal(followed.body.toString(), 'obsah');
  assert.equal(calls.length, 2);
  assert.deepEqual(new Set(calls.map((call) => call.userAgent)), new Set([USER_AGENT]));

  await assert.rejects(
    fetchLimited('https://a.example.cz/start', {
      allowedHosts: ['a.example.cz'],
      fetchImpl: redirectingFetch,
    }),
    /Adresa není povolená/,
  );

  let redirectCalls = 0;
  await assert.rejects(
    fetchLimited('https://a.example.cz/start', {
      allowedHosts: ['a.example.cz'],
      fetchImpl: async () => {
        redirectCalls += 1;
        return new Response(null, {
          status: 302,
          headers: { location: 'https://a.example.cz/dalsi' },
        });
      },
    }),
    /limit přesměrování/,
  );
  assert.equal(redirectCalls, 4);

  await assert.rejects(
    fetchLimited('https://a.example.cz/velky', {
      allowedHosts: ['a.example.cz'],
      fetchImpl: async () => new Response('123456', { status: 200 }),
      maxBytes: 5,
    }),
    /přesahuje 5 bajtů/,
  );

  await assert.rejects(
    fetchLimited('https://a.example.cz/pomaly', {
      allowedHosts: ['a.example.cz'],
      fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('přerušeno')), {
          once: true,
        });
      }),
      timeoutMs: 5,
    }),
    /Stažení selhalo/,
  );
});

test('filtr slov rozlišuje kořeny a nepropašuje ubytování, nabytí ani být', () => {
  for (const title of ['ubytování hostů', 'nabytí vlastnictví', 'mít a být']) {
    assert.equal(isRelevantTitle(title), false, title);
  }
  for (const title of [
    'Ceny bytu v Praze',
    'Nové bydlení pro rodiny',
    'Vývoj hypotečních sazeb',
    'Nájemní smlouva',
    'Stavební zákon',
    'Územní plánování',
    'Katastrální úřad',
    'Pozemkové úpravy',
    'Rodinný dům',
    'Developerský projekt',
    'Spotřebitelské ceny',
    'Inflace v Česku',
  ]) {
    assert.equal(isRelevantTitle(title), true, title);
  }
  for (const title of [
    'Pozvánka na konferenci',
    'Plánovaná odstávka systému',
    'Výpadek webových aplikací',
    'Nový díl podcastu o bydlení',
    'PF 2027',
  ]) {
    assert.equal(isExcludedTitle(title), true, title);
    assert.equal(isRelevantTitle(title), false, title);
  }
});

test('téma je jedno a rozhoduje první shoda v požadovaném pořadí', () => {
  assert.equal(classifyTopic('Hypotéky a nájem nemovitostí'), 'Hypotéky a sazby');
  assert.equal(classifyTopic('Stavební zákon'), 'Zákony a úřady');
  assert.equal(classifyTopic('Výstavba developerského projektu'), 'Stavba');
  assert.equal(classifyTopic('Ceny nemovitostí'), 'Ceny a trh');
  const state = {
    aktualizovano: NOW.toISOString(),
    clanky: [
      {
        titulek: 'Hypotéky a nájem nemovitostí',
        url: 'https://www.example.cz/a',
        zdroj: 'Testovací zdroj',
        datum: NOW.toISOString(),
        tema: classifyTopic('Hypotéky a nájem nemovitostí'),
      },
    ],
  };
  const page = renderPage(state, { zdroje: [testSource()] });
  assert.match(page, /data-tema="Hypotéky a sazby"/);
  assert.equal((page.match(/data-tema="/g) ?? []).length, 1);
});

test('deduplikace odstraní stejnou URL, normalizovaný titulek i číslo článku Kurzy', () => {
  const base = {
    zdroj: 'Kurzy.cz',
    datum: '2026-12-27T10:00:00.000Z',
    tema: 'Ceny a trh',
  };
  const unique = dedupeArticles([
    { ...base, titulek: 'Stejný článek o bytech', url: 'https://zpravy.kurzy.cz/12345-stejny-clanek/' },
    { ...base, titulek: 'Jiný název', url: 'https://www.bydlet.cz/12345-jiny-nazev/' },
    { ...base, titulek: 'Stejný článek o bytech!', url: 'https://jiny.example.cz/a' },
    { ...base, titulek: 'Stejný článek o bytech', url: 'https://jiny.example.cz/b' },
    { ...base, titulek: 'Opravdu jiný článek', url: 'https://zpravy.kurzy.cz/54321-opravdu-jiny/' },
  ]);
  assert.deepEqual(unique.map((article) => article.url), [
    'https://zpravy.kurzy.cz/12345-stejny-clanek/',
    'https://zpravy.kurzy.cz/54321-opravdu-jiny/',
  ]);
});

test('výběr dodrží stáří, počet a limit 80 procent pro jeden název zdroje', () => {
  const make = (zdroj, day, index) => ({
    titulek: `${zdroj} titulek ${index}`,
    url: `https://example.cz/${zdroj}/${index}`,
    zdroj,
    datum: new Date(Date.UTC(2026, 11, day, 10, 0, index)).toISOString(),
    tema: 'Ceny a trh',
  });
  const candidates = [
    ...Array.from({ length: 7 }, (_, index) => make('A', 27, index)),
    ...Array.from({ length: 2 }, (_, index) => make('B', 26, index)),
    make('C', 1, 0),
  ];
  const selected = selectArticles(candidates, {
    now: NOW,
    maxDni: 45,
    maxClanku: 5,
  });
  const counts = {};
  for (const article of selected) {
    counts[article.zdroj] = [...(counts[article.zdroj] ?? []), article];
  }
  assert.equal(selected.length, 5);
  assert.equal(counts.A.length, 4);
  assert.equal(counts.B.length, 1);
  assert.equal(selected.some((article) => article.zdroj === 'C'), false);
});

test('výpadek jednoho zdroje ponechá staré články, skryté a smazané zdroje zmizí', async (t) => {
  const old = (title, url, source, datum = '2026-12-20T10:00:00.000Z') => ({
    titulek: title,
    url,
    zdroj: source,
    datum,
    tema: 'Ceny a trh',
  });
  const sources = [
    testSource({
      id: 'kurzy-reality',
      nazev: 'Kurzy.cz',
      rss: 'https://www.kurzy.cz/rss/reality',
      hosty: ['kurzy.cz', 'bydlet.cz'],
    }),
    testSource({
      id: 'tzb-info',
      nazev: 'Dostupný zdroj',
      rss: 'https://www.dostupny.cz/rss.xml',
      hosty: ['dostupny.cz'],
    }),
  ];
  const project = await temporaryProject(t, {
    sources,
    feeds: {
      'kurzy-reality.xml': feed([
        rssItem({
          title: '<![CDATA[<img src=MARKER_XSS alt=x> Bezpečný bytový titulek]]>',
          link: 'https://zpravy.kurzy.cz/10001-bezpecny-titulek/',
          description: 'POPIS_SE_NESMI_OBJEVIT',
        }),
        rssItem({
          title: 'Skrytý nový článek o nemovitostech',
          link: 'https://zpravy.kurzy.cz/10002-skryty-clanek/',
          date: 'Sun, 27 Dec 2026 09:00:00 GMT',
        }),
      ]),
    },
    robots: {
      'www.kurzy.cz': 'User-agent: *\nAllow: /\n',
    },
    state: {
      aktualizovano: '2026-12-20T12:00:00.000Z',
      clanky: [
        old(
          'Starý dostupný článek o nemovitostech',
          'https://www.dostupny.cz/stary',
          'Dostupný zdroj',
        ),
        old(
          'Skrytý starý článek o nemovitostech',
          'https://www.dostupny.cz/skryty',
          'Dostupný zdroj',
        ),
        old(
          'Článek smazaného zdroje o nemovitostech',
          'https://www.removed.cz/clanek',
          'Smazaný zdroj',
        ),
      ],
    },
    extraConfig: {
      skryte: [
        'https://www.dostupny.cz/skryty',
        'https://zpravy.kurzy.cz/10002-skryty-clanek/',
      ],
      rucne: [
        old(
          'Ručně vložený článek o bydlení',
          'https://www.bydlet.cz/rucne',
          'Kurzy.cz',
          '2026-12-26T10:00:00.000Z',
        ),
      ],
    },
  });

  const result = await runBuild({
    rootDir: project.rootDir,
    vzorkyDir: project.sampleDir,
    now: NOW,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.written, true);
  assert.deepEqual(result.loadedSourceIds, ['kurzy-reality']);
  assert.deepEqual(result.failedSources.map((item) => item.id), ['tzb-info']);

  const state = JSON.parse(await fs.readFile(project.statePath, 'utf8'));
  const titles = state.clanky.map((article) => article.titulek);
  assert.deepEqual(titles, [
    'Bezpečný bytový titulek',
    'Ručně vložený článek o bydlení',
    'Starý dostupný článek o nemovitostech',
  ]);
  const page = await fs.readFile(project.pagePath, 'utf8');
  assert.equal(page.includes('Skrytý starý článek'), false);
  assert.equal(page.includes('Skrytý nový článek'), false);
  assert.equal(page.includes('Článek smazaného zdroje'), false);
  assert.equal(page.includes('POPIS_SE_NESMI_OBJEVIT'), false);
  assert.equal(page.includes('MARKER_OBRAZKU'), false);
  assert.equal(page.includes('MARKER_XSS'), false);
  assert.equal(page.includes('<img src=MARKER'), false);
  assert.match(page, /Bezpečný bytový titulek/);
});

test('když se nenačte žádný zdroj, skončí kódem 1 a nepřepíše soubory', async (t) => {
  const oldState = {
    aktualizovano: '2026-12-20T12:00:00.000Z',
    clanky: [
      {
        titulek: 'Původní stažený článek',
        url: 'https://www.dostupny.cz/puvodni',
        zdroj: 'Dostupný zdroj',
        datum: '2026-12-20T10:00:00.000Z',
        tema: 'Ceny a trh',
      },
    ],
  };
  const source = testSource({
    id: 'tzb-info',
    nazev: 'Dostupný zdroj',
    rss: 'https://www.dostupny.cz/rss.xml',
    hosty: ['dostupny.cz'],
  });
  const project = await temporaryProject(t, {
    sources: [source],
    feeds: {
      'tzb-stavba.xml': feed([
        rssItem({
          title: 'Nenačtený článek o nemovitostech',
          link: 'https://www.dostupny.cz/novy',
        }),
      ]),
    },
    state: oldState,
  });
  const oldDate = new Date('2024-01-02T03:04:05.000Z');
  await fs.utimes(project.statePath, oldDate, oldDate);
  await fs.utimes(project.pagePath, oldDate, oldDate);
  const beforeState = await fs.readFile(project.statePath, 'utf8');
  const beforePage = await fs.readFile(project.pagePath, 'utf8');
  const beforeStat = await fs.stat(project.statePath);
  const beforePageStat = await fs.stat(project.pagePath);

  const result = await runBuild({
    rootDir: project.rootDir,
    vzorkyDir: project.sampleDir,
    now: new Date('2026-12-27T13:00:00.000Z'),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.written, false);
  assert.equal(await fs.readFile(project.statePath, 'utf8'), beforeState);
  assert.equal(await fs.readFile(project.pagePath, 'utf8'), beforePage);
  assert.equal((await fs.stat(project.statePath)).mtimeMs, beforeStat.mtimeMs);
  assert.equal((await fs.stat(project.pagePath)).mtimeMs, beforePageStat.mtimeMs);
});

test('stejný seznam článků nepřepíše stav ani stránku', async (t) => {
  const source = testSource({
    id: 'kurzy-reality',
    nazev: 'Kurzy.cz',
    rss: 'https://www.kurzy.cz/rss/reality',
    hosty: ['kurzy.cz'],
  });
  const project = await temporaryProject(t, {
    sources: [source],
    feeds: {
      'kurzy-reality.xml': feed([
        rssItem({
          title: 'Nemovitosti na trhu v Praze',
          link: 'https://zpravy.kurzy.cz/777-nemovitosti/',
          date: 'Sun, 27 Dec 2026 10:00:00 GMT',
        }),
      ]),
    },
    robots: {
      'www.kurzy.cz': 'User-agent: *\nAllow: /\n',
    },
  });

  const first = await runBuild({
    rootDir: project.rootDir,
    vzorkyDir: project.sampleDir,
    now: NOW,
  });
  assert.equal(first.written, true);
  const stateBefore = await fs.readFile(project.statePath, 'utf8');
  const pageBefore = await fs.readFile(project.pagePath, 'utf8');
  const oldDate = new Date('2024-02-03T04:05:06.000Z');
  await fs.utimes(project.statePath, oldDate, oldDate);
  await fs.utimes(project.pagePath, oldDate, oldDate);
  const stateStat = await fs.stat(project.statePath);
  const pageStat = await fs.stat(project.pagePath);

  const second = await runBuild({
    rootDir: project.rootDir,
    vzorkyDir: project.sampleDir,
    now: new Date('2026-12-27T13:00:00.000Z'),
  });
  assert.equal(second.exitCode, 0);
  assert.equal(second.written, false);
  assert.equal(await fs.readFile(project.statePath, 'utf8'), stateBefore);
  assert.equal(await fs.readFile(project.pagePath, 'utf8'), pageBefore);
  assert.equal((await fs.stat(project.statePath)).mtimeMs, stateStat.mtimeMs);
  assert.equal((await fs.stat(project.pagePath)).mtimeMs, pageStat.mtimeMs);
  assert.equal(JSON.parse(stateBefore).aktualizovano, NOW.toISOString());
});

test('výstup obsahuje české datum, dostupné filtry, zdroje a licenční informace', () => {
  const source = testSource({
    nazev: 'Kurzy.cz',
    licence: 'CC BY 4.0',
    licenceUrl: 'https://creativecommons.org/licenses/by/4.0/deed.cs',
  });
  const state = {
    aktualizovano: NOW.toISOString(),
    clanky: [
      {
        titulek: 'Nový bytový projekt v Praze',
        url: 'https://www.example.cz/projekt',
        zdroj: 'Kurzy.cz',
        datum: NOW.toISOString(),
        tema: 'Stavba',
      },
    ],
  };
  const page = renderPage(state, { zdroje: [source] });
  assert.match(page, /<html lang="cs" class="no-js">/);
  assert.match(page, /<title>Realitní zprávy \| AI Bot Ares<\/title>/);
  assert.match(page, /<link rel="canonical" href="https:\/\/aibotares\.cz\/zpravy\.html">/);
  assert.match(page, /property="og:image" content="https:\/\/aibotares\.cz\/og-image\.jpg"/);
  assert.match(page, /<h1>Realitní zprávy<\/h1>/);
  assert.match(page, /Aktualizováno 27\. 12\. 2026 13:00/);
  assert.match(page, /<form class="filters" id="filtr" aria-label="Filtrovat články" hidden>/);
  assert.match(page, /neděle 27\. prosince/);
  assert.match(page, /aria-live="polite">1 článek<\/p>/);
  assert.match(page, /Zobrazit další/);
  assert.match(page, /Odkud články jsou/);
  assert.match(page, /Titulky: Kurzy\.cz, licence <a[^>]+>CC BY 4\.0<\/a>/);
  assert.match(page, /href="vstup\.html#kontakt">Napište nám<\/a> a zdroj odebereme\./);
  assert.match(page, /Za obsah článků odpovídá vydavatel\./);
  assert.equal(page.includes('NewsArticle'), false);
  assert.equal(page.includes('application/ld+json'), false);
});

test('titulek z MMR useknutý na 100 znaků končí celým slovem a třemi tečkami', () => {
  const dlouhy = `${'Novela stavebního zákona '.repeat(5)}`.slice(0, 98) + 'Úř';
  const vysledek = cleanTitle(dlouhy, { id: 'mmr' });
  assert.ok(vysledek.endsWith('…') && !vysledek.includes('Úř'));
  assert.equal(cleanTitle('Novela stavebního zákona', { id: 'mmr' }), 'Novela stavebního zákona');
  assert.equal(cleanTitle(dlouhy, { id: 'cnb' }), dlouhy);
});

test('přísný výběr pustí jen reality, širší i komerční budovy', () => {
  for (const title of ['Druhá splátka daně z nemovitostí se blíží', 'Tisíce bytů potřebují úřady (audio)', 'Vláda mění stavební zákon']) {
    assert.ok(isStrictlyRealEstate(title), title);
  }
  for (const title of ['Vzácné majny se zabydlují v jihlavské zoo', 'Inflace v USA klesla', 'Alpaky a klokan na Statku', 'Firma najme sto lidí']) {
    assert.ok(!isStrictlyRealEstate(title), title);
  }
  assert.ok(isBroadlyRealEstate('PSN koupila Škodův palác v centru Prahy'));
  assert.ok(!isBroadlyRealEstate('V Alzheimer centrech už je 26 tisíc Čechů'));
  assert.ok(!isBroadlyRealEstate('Chceš vlastní bydlení? (video)'));
});

test('témata rozliší komerční zprávy, stavbu a ceny', () => {
  assert.equal(classifyTopic('PSN koupila Škodův palác v centru Prahy'), 'Komerční a investice');
  assert.equal(classifyTopic('Pozemky pro bydlení zdražily za deset let'), 'Ceny a trh');
  assert.equal(classifyTopic('Hrubá stavba kolejí v Ostravě je dokončena'), 'Stavba');
});

test('skoro stejný titulek do čtyř dnů je tatáž zpráva, jiný obsah ne', () => {
  const a = { titulek: 'Hypotéky poprvé po osmi měsících nepatrně zlevnily, šestiprocentní hranice zatím zůstává nepokořená', datum: '2026-12-10T08:00:00Z' };
  const b = { titulek: 'Hypotéky poprvé po 8 měsících nepatrně zlevnily, šestiprocentní hranice zatím zůstává nepokořená', datum: '2026-12-09T08:00:00Z' };
  assert.ok(areNearDuplicates(a, b));
  assert.ok(!areNearDuplicates(a, { ...b, datum: '2026-11-09T08:00:00Z' }));
  assert.ok(!areNearDuplicates(a, { titulek: 'Hypotéky v Česku začaly zlevňovat, po osmi měsících zdražování', datum: a.datum }));
});
