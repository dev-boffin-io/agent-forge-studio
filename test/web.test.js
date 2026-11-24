'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const web = require('../lib/web');

test('isPrivateHost: localhost/LAN/link-local are private, the rest are not', () => {
  for (const u of [
    'http://localhost:3000/x', 'http://LOCALHOST/', 'https://printer.local/status',
    'http://db.internal/', 'http://127.0.0.1:8080/', 'http://10.1.2.3/',
    'http://192.168.0.5/', 'http://172.16.9.9/', 'http://172.31.1.1/',
    'http://169.254.169.254/latest/meta-data/', 'http://[::1]:8000/',
    'http://[fd00::1]/', 'http://0.0.0.0/',
  ]) assert.equal(web.isPrivateHost(u), true, u);

  for (const u of [
    'https://example.com/', 'https://8.8.8.8/', 'http://172.32.0.1/',
    'https://api.github.com/repos', 'not-a-url',
  ]) assert.equal(web.isPrivateHost(u), false, u);
});

test('isPrivateIp: IPv4, IPv6, mapped and link-local ranges are private', () => {
  for (const ip of ['0.0.0.0', '10.0.0.1', '127.0.0.1', '100.64.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '192.0.0.1', '198.18.0.1', '224.0.0.1', '::', '::1', 'fc00::1', 'fd00::1', 'fe80::1', 'ff02::1', '64:ff9b::a00:1', '2001:db8::1', '::ffff:127.0.0.1']) {
    assert.equal(web.isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '198.51.100.1', '2606:4700:4700::1111', 'not-an-ip']) {
    assert.equal(web.isPrivateIp(ip), false, ip);
  }
});

test('webfetch blocks private DNS targets and private redirects', async () => {
  const origFetch = global.fetch;
  const origLookup = dns.lookup;
  try {
    dns.lookup = async () => [{ address: '127.0.0.1', family: 4 }];
    global.fetch = async () => { throw new Error('private target was fetched'); };
    await assert.rejects(() => web.webfetch({ url: 'https://public.example/secret' }), /resolves to a private\/internal address/i);
    dns.lookup = async () => [{ address: '8.8.8.8', family: 4 }];
    global.fetch = async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    await assert.rejects(() => web.webfetch({ url: 'https://public.example/start' }), /redirect to a private\/internal address/i);
  } finally {
    global.fetch = origFetch;
    dns.lookup = origLookup;
  }
});

test('webfetch follows safe redirects and returns the final URL', async () => {
  const origFetch = global.fetch;
  const origLookup = dns.lookup;
  const seen = [];
  try {
    dns.lookup = async () => [{ address: '8.8.8.8', family: 4 }];
    global.fetch = async (url) => {
      seen.push(String(url));
      if (seen.length === 1) return new Response(null, { status: 302, headers: { location: 'https://example.com/final' } });
      return new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } });
    };
    const r = await web.webfetch({ url: 'https://example.com/start' });
    assert.equal(r.url, 'https://example.com/final');
    assert.equal(r.content, 'hello');
    assert.equal(seen.length, 2);
  } finally {
    global.fetch = origFetch;
    dns.lookup = origLookup;
  }
});

test('htmlToMarkdown: headings, links, emphasis, lists and code', () => {
  const md = web.htmlToMarkdown(`
    <html><head><title>t</title></head><body>
    <h1>Title</h1>
    <p>Hello <strong>world</strong> and <em>friends</em>.</p>
    <ul><li>one</li><li>two</li></ul>
    <pre>const x = 1;</pre>
    <p>See <a href="https://example.com/docs">the docs</a>.</p>
    <script>alert(1)</script>
    </body></html>`);
  assert.ok(md.includes('# Title'));
  assert.ok(md.includes('**world**'));
  assert.ok(md.includes('*friends*'));
  assert.ok(md.includes('- one'));
  assert.ok(md.includes('- two'));
  assert.ok(md.includes('```'));
  assert.ok(md.includes('const x = 1;'));
  assert.ok(md.includes('[the docs](https://example.com/docs)'));
  assert.ok(!md.includes('alert(1)'));
  assert.ok(!md.includes('<script>'));
  assert.ok(!md.includes('<h1>'));
});

test('websearch ddg parser deduplicates by url', () => {
  const html = `
    <a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fa">A</a>
    <a class="result__snippet">snip a</a>
    <a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fa">A2</a>
    <a class="result__snippet">snip a2</a>
    <a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fb">B</a>
    <a class="result__snippet">snip b</a>
  `;
  const items = web.websearch._parseHtml(html, 10);
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://example.com/a');
  assert.equal(items[1].url, 'https://example.com/b');
});

test('websearch cache ttl and dedup across variants', async () => {
  const web2 = require('../lib/web');
  web2.websearch._cache.clear();
  const orig = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return new Response('<a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fx">X</a><a class="result__snippet">s</a>', { status: 200 });
  };
  try {
    const r1 = await web2.websearch('hello world test', {}, 5);
    const r2 = await web2.websearch('hello world test', {}, 5);
    assert.ok(calls <= 2);
    assert.ok(r1.includes('example.com/x'));
    assert.ok(r2.includes('example.com/x'));
  } finally {
    global.fetch = orig;
  }
});

test('websearch throws clear error if ddg returns unparseable html', async () => {
  const web2 = require('../lib/web');
  web2.websearch._cache.clear();
  const orig = global.fetch;
  global.fetch = async () => new Response('<html>blocked</html>', { status: 200 });
  try {
    await assert.rejects(() => web2.websearch('blocked', {}, 5), /no parseable results|DuckDuckGo/);
  } finally {
    global.fetch = orig;
  }
});

test('recency passed only via df; query remains clean', async () => {
  const web2 = require('../lib/web');
  web2.websearch._cache.clear();
  const orig = global.fetch;
  let seenUrl = '';
  global.fetch = async (url) => { seenUrl = String(url); return new Response('<a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fq">Q</a><a class="result__snippet">s</a>', { status: 200 }); };
  try {
    await web2.websearch('my test query', {}, 5, { recency: 'week' });
    const u = new URL(seenUrl);
    assert.equal(u.searchParams.get('df'), 'w');
    assert.equal(u.searchParams.get('q'), 'my test query');
  } finally {
    global.fetch = orig;
  }
});

test('recency day/month/year map and invalid recency omitted', async () => {
  const web2 = require('../lib/web');
  web2.websearch._cache.clear();
  const orig = global.fetch;
  const urls = [];
  global.fetch = async (url) => { urls.push(String(url)); return new Response('<a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fq">Q</a><a class="result__snippet">s</a>', { status: 200 }); };
  try {
    await web2.websearch('q1', {}, 1, { recency: 'day' });
    await web2.websearch('q2', {}, 1, { recency: 'month' });
    await web2.websearch('q3', {}, 1, { recency: 'year' });
    await web2.websearch('q4', {}, 1, { recency: 'bad' });
    assert.equal(new URL(urls[0]).searchParams.get('df'), 'd');
    assert.equal(new URL(urls[1]).searchParams.get('df'), 'm');
    assert.equal(new URL(urls[2]).searchParams.get('df'), 'y');
    assert.equal(new URL(urls[3]).searchParams.get('df'), null);
  } finally {
    global.fetch = orig;
  }
});

test('site_type docs/news applied without polluting recency mapping', async () => {
  const web2 = require('../lib/web');
  web2.websearch._cache.clear();
  const orig = global.fetch;
  let seen = '';
  global.fetch = async (url) => { seen = String(url); return new Response('<a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fq">Q</a><a class="result__snippet">s</a>', { status: 200 }); };
  try {
    await web2.websearch('test', {}, 1, { recency: 'day', site_type: 'docs' });
    const u = new URL(seen);
    assert.equal(u.searchParams.get('df'), 'd');
    assert.ok(!u.searchParams.get('q').includes('documentation'));
  } finally {
    global.fetch = orig;
  }
});

test('ddg parser handles href before class and lite-style markup', () => {
  const web2 = require('../lib/web');
  const html = `
    <a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x" class="result__a">Alpha</a>
    <a class="result__snippet" href="x">snip a</a>
    <a rel="nofollow" href="https://example.com/b" class='result-link'>Beta</a>
    <td class='result-snippet'>snip b</td>
  `;
  const items = web2.websearch._parseHtml(html, 10);
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://example.com/a');
  assert.equal(items[0].snippet, 'snip a');
  assert.equal(items[1].url, 'https://example.com/b');
  assert.equal(items[1].snippet, 'snip b');
});

test('ddg bot-check page reports blocking, not a silent empty result', () => {
  const web2 = require('../lib/web');
  assert.throws(() => web2.websearch._parseHtml('<div class="anomaly-modal">x</div>', 5), /blocked/);
});
