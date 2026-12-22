import { secp256k1 } from '@noble/curves/secp256k1.js'
import { base58 } from '@scure/base'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const { app } = await import('../.test-bundle/serverApi.mjs')
const { resolvePdsEndpoint, fetchRepoRecord } = await import(
  '../.test-bundle/manga.mjs'
)

const AUD = 'did:web:skybind.blue#skybind_api'
const LXM = 'blue.skybind.manageLink'
const AUTHOR = 'did:plc:abcdefghijklmnopqrstuvwx'
const OTHER = `did:plc:${'otherauthor'.padEnd(24, 'a')}`
const SUBJECT_CID = 'bafyreisubjectaaaaaaaaaa'
const RECORD_CID = 'bafyreirecordaaaaaaaaaaa'
const WRONG_CID = 'bafyreiwrongaaaaaaaaaaaa'
const COLLECTION = 'blue.skybind.comic'
const PDS = 'https://pds.example.com'

const plcDid = (name) => `did:plc:${name.padEnd(24, 'x').slice(0, 24)}`
const postUri = (rkey, did = AUTHOR) => `at://${did}/app.bsky.feed.post/${rkey}`
const recUri = (rkey, did = AUTHOR) => `at://${did}/${COLLECTION}/${rkey}`
const viewer = (id) => `https://skybind.blue/v/${id}`

const priv = secp256k1.utils.randomSecretKey()
const pub = secp256k1.getPublicKey(priv)
const privOther = secp256k1.utils.randomSecretKey()
const pubOther = secp256k1.getPublicKey(privOther)
const toMultikey = (publicKey) =>
  'z' + base58.encode(new Uint8Array([0xe7, 0x01, ...publicKey]))

const b64url = (bytes) =>
  Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)))
const now = () => Math.floor(Date.now() / 1000)
const signWith = (privateKey, h, p) => {
  const hash = new Uint8Array(
    createHash('sha256').update(new TextEncoder().encode(`${h}.${p}`)).digest(),
  )
  const sig = secp256k1.sign(hash, privateKey, { prehash: false })
  return sig instanceof Uint8Array ? sig : sig.toBytes('compact')
}
const makeJwt = (iss = AUTHOR, privateKey = priv) => {
  const h = enc({ typ: 'JWT', alg: 'ES256K' })
  const p = enc({
    iss,
    aud: AUD,
    lxm: LXM,
    iat: now(),
    exp: now() + 60,
    jti: 'nonce-' + Math.random().toString(36).slice(2),
  })
  return `${h}.${p}.${b64url(signWith(privateKey, h, p))}`
}

const didDocs = new Map() // DID -> DID document
const records = new Map() // `${repo}|${collection}|${rkey}` -> getRecord response
const threads = new Map() // Post URI -> post view
const threadReplies = new Map() // Post URI -> direct reply URIs
const feeds = new Map() // DID -> getAuthorFeed items (single page, no cursor)
const fetchLog = []
let lastDidFetchInit = null
let fetchOverride = null

didDocs.set(AUTHOR, {
  id: AUTHOR,
  verificationMethod: [
    {
      id: `${AUTHOR}#atproto`,
      type: 'Multikey',
      controller: AUTHOR,
      publicKeyMultibase: toMultikey(pub),
    },
  ],
  service: [
    {
      id: '#atproto_pds',
      type: 'AtprotoPersonalDataServer',
      serviceEndpoint: PDS,
    },
  ],
})
didDocs.set(OTHER, {
  id: OTHER,
  verificationMethod: [
    {
      id: `${OTHER}#atproto`,
      type: 'Multikey',
      controller: OTHER,
      publicKeyMultibase: toMultikey(pubOther),
    },
  ],
  service: [
    {
      id: '#atproto_pds',
      type: 'AtprotoPersonalDataServer',
      serviceEndpoint: PDS,
    },
  ],
})

// Match the AppView: posts at the depth cap keep replyCount but omit replies.
const THREAD_DEPTH_CAP = 10
const buildThread = (uri, depth) => {
  const children = threadReplies.get(uri) ?? []
  return {
    $type: 'app.bsky.feed.defs#threadViewPost',
    post: { ...threads.get(uri), replyCount: children.length },
    ...(depth > 0
      ? { replies: children.map((child) => buildThread(child, depth - 1)) }
      : {}),
  }
}

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input))
  fetchLog.push(url.toString())
  if (fetchOverride) {
    const forced = fetchOverride(url, init)
    if (forced) {
      return forced
    }
  }
  if (url.hostname === 'plc.directory') {
    lastDidFetchInit = init ?? null
    const doc = didDocs.get(url.pathname.slice(1))
    return doc
      ? Response.json(doc)
      : new Response('not found', { status: 404 })
  }
  if (url.pathname === '/.well-known/did.json') {
    lastDidFetchInit = init ?? null
    const doc = didDocs.get(`did:web:${url.hostname}`)
    return doc
      ? Response.json(doc)
      : new Response('not found', { status: 404 })
  }
  if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
    const key = `${url.searchParams.get('repo')}|${url.searchParams.get('collection')}|${url.searchParams.get('rkey')}`
    const rec = records.get(key)
    return rec
      ? Response.json(rec)
      : Response.json(
          { error: 'RecordNotFound', message: 'Could not locate record' },
          { status: 400 },
        )
  }
  if (url.pathname === '/xrpc/app.bsky.feed.getAuthorFeed') {
    const actor = url.searchParams.get('actor')
    return Response.json({ feed: feeds.get(actor) ?? [] })
  }
  if (url.pathname === '/xrpc/app.bsky.feed.getPostThread') {
    const uri = url.searchParams.get('uri')
    const depth = Math.min(Number(url.searchParams.get('depth')), THREAD_DEPTH_CAP)
    return threads.has(uri)
      ? Response.json({ thread: buildThread(uri, depth) })
      : Response.json(
          { error: 'NotFound', message: 'Post not found' },
          { status: 400 },
        )
  }
  return new Response(`unexpected fetch: ${url}`, { status: 500 })
}

const makeDb = () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  const get = (id) => sqlite.prepare('SELECT * FROM manga_links WHERE id = ?').get(id)
  return {
    // Map-like view of the table for test setup and assertions.
    rows: {
      get,
      has: (id) => Boolean(get(id)),
      set: (id, row) => {
        const full = { pages_json: '[]', created_at: null, ...row, id }
        const keys = Object.keys(full)
        sqlite
          .prepare(
            `INSERT OR REPLACE INTO manga_links (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
          )
          .run(...Object.values(full))
      },
      delete: (id) => sqlite.prepare('DELETE FROM manga_links WHERE id = ?').run(id),
      values: () => sqlite.prepare('SELECT * FROM manga_links').all(),
      get size() {
        return this.values().length
      },
    },
    prepare: (sql) => ({
      bind: (...args) => ({
        first: async () => sqlite.prepare(sql).get(...args) ?? null,
        all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
        run: async () => ({
          meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) },
        }),
      }),
    }),
  }
}

const db = makeDb()
const env = {
  DB: db,
  APP_URL: 'https://skybind.blue',
  BSKY_PUBLIC_API: 'https://public.api.bsky.app',
}
const ctx = {
  waitUntil(promise) {
    Promise.resolve(promise).catch(() => {})
  },
  passThroughOnException() {},
}

// Skip edge caching so viewer tests always exercise the request handler.
globalThis.caches = {
  default: {
    async match() {
      return undefined
    },
    async put() {},
  },
}

// Use a fresh IP per request to isolate rate limits between tests.
let ipCounter = 0
const nextIp = () => `203.0.113.${(ipCounter += 1)}`
const post = (path, body, opts = {}) =>
  app.request(
    path,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': opts.ip ?? nextIp(),
        ...(opts.auth ? { Authorization: `Bearer ${opts.auth}` } : {}),
      },
      body: opts.rawBody ?? JSON.stringify(body),
    },
    env,
    ctx,
  )

const send = (path, method, opts = {}) =>
  app.request(
    path,
    {
      method,
      headers: {
        'CF-Connecting-IP': opts.ip ?? nextIp(),
        ...(opts.auth ? { Authorization: `Bearer ${opts.auth}` } : {}),
      },
    },
    env,
    ctx,
  )

const addRow = (id, overrides = {}) => {
  db.rows.set(id, {
    id,
    author_did: AUTHOR,
    title: null,
    start_side: null,
    original_post_uri: 'pending',
    state: 'pending',
    record_cid: null,
    ...overrides,
  })
}
const setRecord = (rkey, value, cid = RECORD_CID) => {
  records.set(`${AUTHOR}|${COLLECTION}|${rkey}`, {
    uri: recUri(rkey),
    cid,
    value,
  })
}
const comicValue = (linkId, rkey, overrides = {}) => ({
  $type: COLLECTION,
  subject: { uri: postUri(rkey), cid: SUBJECT_CID },
  url: viewer(linkId),
  createdAt: '2026-08-01T00:00:00.000Z',
  ...overrides,
})
const feedPost = (rkey, text, opts = {}) => ({
  post: {
    uri: postUri(rkey, opts.did ?? AUTHOR),
    cid: SUBJECT_CID,
    author: { did: opts.did ?? AUTHOR },
    record: {
      text,
      createdAt: opts.createdAt ?? '2026-08-01T00:00:00.000Z',
      ...(opts.reply ? { reply: {} } : {}),
    },
    embed: opts.noImage
      ? undefined
      : {
          $type: 'app.bsky.embed.images#view',
          images: [{ fullsize: 'https://cdn.example.com/feed.jpg' }],
        },
  },
  ...(opts.reason ? { reason: { $type: 'app.bsky.feed.defs#reasonRepost' } } : {}),
})
const isoAt = (epochSec) => new Date(epochSec * 1000).toISOString()

const setThreadPost = (rkey, overrides = {}) => {
  threads.set(postUri(rkey), {
    uri: postUri(rkey),
    cid: SUBJECT_CID,
    author: { did: AUTHOR },
    record: { createdAt: '2026-08-01T00:00:00.000Z', text: '' },
    replyCount: 0,
    ...overrides,
  })
}

let pass = 0
let fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass += 1
    console.log(`ok   ${name}`)
  } else {
    fail += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
// Match the expected error so unrelated failures cannot pass rejection tests.
const expectResponse = async (name, res, status, fragment) => {
  const body = await res.json().catch(() => ({}))
  const message = typeof body.error === 'string' ? body.error : ''
  ok(
    name,
    res.status === status && (!fragment || message.includes(fragment)),
    `status=${res.status} body=${JSON.stringify(body)}`,
  )
  return body
}

console.log('--- resolvePdsEndpoint: SSRF guards (no network call may escape) ---')
const ssrfDids = [
  'did:web:localhost%3A8080',
  'did:web:127.0.0.1',
  'did:web:169.254.169.254',
  'did:web:example.com%2Fpath',
  'did:web:user%40evil.example.com',
  'did:web:foo.internal',
  'did:web:foo.local',
  'did:web:Example.COM',
  'did:evil:whatever',
  'did:plc:tooshort',
]
for (const bad of ssrfDids) {
  const before = fetchLog.length
  let rejected = false
  try {
    await resolvePdsEndpoint(bad)
  } catch {
    rejected = true
  }
  ok(
    `resolve ${bad.slice(0, 48)} rejected without network`,
    rejected && fetchLog.length === before,
    rejected ? `fetched: ${fetchLog[fetchLog.length - 1]}` : 'resolved',
  )
}

console.log('--- resolvePdsEndpoint: document handling ---')
{
  const did = plcDid('pdshappyaaaa')
  didDocs.set(did, { ...didDocs.get(AUTHOR), id: did })
  const endpoint = await resolvePdsEndpoint(did)
  ok('valid DID resolves to PDS origin', endpoint === PDS, endpoint)
  ok(
    'DID doc fetched with redirect:manual',
    lastDidFetchInit?.redirect === 'manual',
    JSON.stringify(lastDidFetchInit),
  )
  const before = fetchLog.length
  await resolvePdsEndpoint(did)
  ok('repeat resolve served from cache (no refetch)', fetchLog.length === before)
}
{
  const did = plcDid('pdsredirect2')
  fetchOverride = () =>
    new Response(null, {
      status: 301,
      headers: { Location: 'http://169.254.169.254/latest/meta-data' },
    })
  let rejected = false
  try {
    await resolvePdsEndpoint(did)
  } catch {
    rejected = true
  }
  fetchOverride = null
  const followed = fetchLog.some((u) => u.includes('169.254.169.254'))
  ok('redirect response rejected, target never fetched', rejected && !followed)
}
{
  const did = plcDid('pdsbigdoc222')
  fetchOverride = () =>
    new Response(new ReadableStream({ pull() {} }), {
      status: 200,
      headers: { 'content-length': String(70 * 1024) },
    })
  let message = ''
  try {
    await resolvePdsEndpoint(did)
  } catch (err) {
    message = err instanceof Error ? err.message : String(err)
  }
  fetchOverride = null
  ok('oversized DID doc rejected', /大きすぎ/.test(message), message)
}
{
  const did = plcDid('pdswrongid22')
  didDocs.set(did, { id: plcDid('someoneelse2'), service: didDocs.get(AUTHOR).service })
  let rejected = false
  try {
    await resolvePdsEndpoint(did)
  } catch {
    rejected = true
  }
  ok('DID doc id mismatch rejected', rejected)
}
const badEndpoints = [
  ['httpendpoint', 'http://pds.example.com'],
  ['pathendpoint', 'https://pds.example.com/base'],
  ['userendpoint', 'https://user@pds.example.com'],
  ['numendpoint2', 42],
  ['metaendpoint', 'https://169.254.169.254'],
  ['loopendpoint', 'https://127.0.0.1'],
  ['lhostendpoin', 'https://localhost'],
  ['rfcendpointa', 'https://10.0.0.5'],
  ['vsixendpoint', 'https://[::1]'],
  ['tldendpointa', 'https://internal-pds.internal'],
]
for (const [name, endpoint] of badEndpoints) {
  const did = plcDid(name)
  didDocs.set(did, {
    id: did,
    service: [
      { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: endpoint },
    ],
  })
  let rejected = false
  try {
    await resolvePdsEndpoint(did)
  } catch {
    rejected = true
  }
  ok(`invalid PDS endpoint ${JSON.stringify(endpoint)} rejected`, rejected)
}
{
  // PDS service endpoints may include an explicit port.
  const did = plcDid('portendpoint')
  didDocs.set(did, {
    id: did,
    service: [
      {
        id: '#atproto_pds',
        type: 'AtprotoPersonalDataServer',
        serviceEndpoint: 'https://pds.example.com:8443',
      },
    ],
  })
  const endpoint = await resolvePdsEndpoint(did)
  ok(
    'custom-port PDS endpoint accepted',
    endpoint === 'https://pds.example.com:8443',
    endpoint,
  )
}
{
  const did = 'did:web:pds-host.example.org'
  didDocs.set(did, {
    id: did,
    service: [
      { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS },
    ],
  })
  const endpoint = await resolvePdsEndpoint(did)
  ok('valid did:web resolves to its PDS', endpoint === PDS, endpoint)
}

console.log('--- PDS record fetch: response handling ---')
{
  let redirectInit = null
  fetchOverride = (url, init) => {
    if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
      redirectInit = init
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://internal-target.example.org/steal' },
      })
    }
    return null
  }
  let rejected = false
  try {
    await fetchRepoRecord(PDS, AUTHOR, COLLECTION, 'rkredirbody')
  } catch {
    rejected = true
  }
  fetchOverride = null
  ok(
    'redirecting PDS response rejected with redirect:manual',
    rejected && redirectInit?.redirect === 'manual',
    JSON.stringify(redirectInit),
  )
  ok(
    'PDS redirect target never fetched',
    !fetchLog.some((u) => u.includes('internal-target.example.org')),
  )
}
{
  let served = 0
  fetchOverride = (url) => {
    if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
      const stream = new ReadableStream({
        pull(controller) {
          served += 65536
          controller.enqueue(new Uint8Array(65536))
        },
      })
      return new Response(stream, { status: 200 })
    }
    return null
  }
  let message = ''
  try {
    await fetchRepoRecord(PDS, AUTHOR, COLLECTION, 'rkbigbody')
  } catch (err) {
    message = err instanceof Error ? err.message : String(err)
  }
  fetchOverride = null
  ok('oversized record body rejected', /大きすぎ/.test(message), message)
  ok(
    'body read stopped near the 512KB cap',
    served <= 512 * 1024 + 2 * 65536,
    `${served} bytes served`,
  )
}
{
  setRecord('rkbigjson', { $type: COLLECTION, filler: 'x'.repeat(600 * 1024) })
  let message = ''
  try {
    await fetchRepoRecord(PDS, AUTHOR, COLLECTION, 'rkbigjson')
  } catch (err) {
    message = err instanceof Error ? err.message : String(err)
  }
  ok('600KB of valid record JSON rejected', /大きすぎ/.test(message), message)
}
{
  const id = 'lnkmaxpost'
  const rkey = 'rkmaxposts'
  addRow(id)
  setRecord(
    rkey,
    comicValue(id, rkey, {
      posts: Array.from({ length: 1000 }, (_, i) =>
        i
          ? {
              uri: postUri(`3k${String(i).padStart(11, 'x')}`),
              cid: `bafyrei${'a'.repeat(52)}`,
            }
          : { uri: postUri(rkey), cid: SUBJECT_CID },
      ),
    }),
  )
  setThreadPost(rkey)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('record with 1000 posts accepted', res, 200)
}
{
  const started = Date.now()
  fetchOverride = (url, init) => {
    if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{'))
          // Keep the stream open until the fetch timeout aborts it.
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.error(new Error('aborted'))
            } catch {}
          })
        },
      })
      return new Response(stream, { status: 200 })
    }
    return null
  }
  let rejected = false
  try {
    await fetchRepoRecord(PDS, AUTHOR, COLLECTION, 'rkslowbody')
  } catch {
    rejected = true
  }
  fetchOverride = null
  const elapsed = Date.now() - started
  ok(
    'slow record body aborted by timeout (~10s)',
    rejected && elapsed >= 9000 && elapsed < 20000,
    `${elapsed}ms`,
  )
}

console.log('--- /api/manga/complete (record mode) ---')
{
  const id = 'lnkhappy01'
  const rkey = 'rkhappy'
  addRow(id)
  setRecord(
    rkey,
    comicValue(id, rkey, {
      title: 'テスト漫画',
      startSide: 'left',
      posts: [{ uri: postUri(rkey), cid: SUBJECT_CID }],
    }),
  )
  setThreadPost(rkey)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  const body = await expectResponse('pending link completed by record', res, 200)
  ok('response carries recordCid + pending', body.recordCid === RECORD_CID && body.pending === true)
  const row = db.rows.get(id)
  ok(
    'row activated with record metadata',
    row.state === 'active' &&
      row.original_post_uri === postUri(rkey) &&
      row.record_cid === RECORD_CID &&
      row.title === 'テスト漫画' &&
      row.start_side === 'left',
    JSON.stringify(row),
  )
}
{
  const res = await post('/api/manga/complete', {
    id: 'lnkmissing',
    recordUri: recUri('rkmissing'),
    recordCid: RECORD_CID,
  })
  await expectResponse('unknown link id -> 404', res, 404)
}
{
  const id = 'lnkbaduri1'
  addRow(id)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: `at://${AUTHOR}/wrong.collection/rk`,
    recordCid: RECORD_CID,
  })
  await expectResponse('malformed recordUri -> 400', res, 400, 'recordUri')
}
{
  const id = 'lnkforeign'
  addRow(id)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri('rkforeign', OTHER),
    recordCid: RECORD_CID,
  })
  await expectResponse(
    "record in someone else's repo -> 403",
    res,
    403,
    '作者本人のレコード',
  )
}
{
  const id = 'lnknorec01'
  const rkey = 'rknorec'
  addRow(id)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('record not found on PDS -> 502', res, 502, 'レコードの取得')
}
{
  const id = 'lnkcid0001'
  const rkey = 'rkcid'
  addRow(id)
  setRecord(rkey, comicValue(id, rkey))
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: WRONG_CID,
  })
  await expectResponse('recordCid mismatch (TOCTOU) -> 409', res, 409, '変更され')
}
{
  const id = 'lnktype001'
  const rkey = 'rktype'
  addRow(id)
  setRecord(rkey, { ...comicValue(id, rkey), $type: 'app.bsky.feed.post' })
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('wrong $type -> 400', res, 400, '$type')
}
{
  const id = 'lnkurl0001'
  const rkey = 'rkurl'
  addRow(id)
  setRecord(rkey, comicValue('someOtherLink', rkey))
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('record bound to another link -> 400', res, 400, 'url')
}
{
  const id = 'lnkrkey001'
  const rkey = 'rkmis'
  addRow(id)
  setRecord(rkey, comicValue(id, 'rkdifferent'))
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('record rkey != subject rkey -> 400', res, 400, 'rkey')
}
{
  const id = 'lnkdup0001'
  const rkey = 'rkdup'
  addRow(id)
  setRecord(
    rkey,
    comicValue(id, rkey, {
      posts: [
        { uri: postUri(rkey), cid: SUBJECT_CID },
        { uri: postUri(rkey), cid: SUBJECT_CID },
      ],
    }),
  )
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('duplicate posts entries -> 400', res, 400, 'posts')
}
{
  const id = 'lnkmix0001'
  const rkey = 'rkmix'
  addRow(id)
  setRecord(
    rkey,
    comicValue(id, rkey, {
      posts: [
        { uri: postUri(rkey), cid: SUBJECT_CID },
        { uri: postUri('rkmix2', OTHER), cid: SUBJECT_CID },
      ],
    }),
  )
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse("foreign author's post in posts -> 400", res, 400, 'posts')
}
{
  const id = 'lnkfirst01'
  const rkey = 'rkfirst'
  addRow(id)
  setRecord(
    rkey,
    comicValue(id, rkey, {
      posts: [{ uri: postUri('rkfirstother'), cid: SUBJECT_CID }],
    }),
  )
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('posts[0] != subject -> 400', res, 400, 'subject')
}
{
  const id = 'lnklive001'
  const rkey = 'rklive'
  addRow(id)
  setRecord(rkey, comicValue(id, rkey))
  setThreadPost(rkey, { cid: WRONG_CID })
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('subject CID != live post CID -> 400', res, 400, 'CID')
}
{
  const id = 'lnkimp0001'
  const rkey = 'rkimp'
  addRow(id)
  setRecord(rkey, comicValue(id, rkey))
  setThreadPost(rkey, { author: { did: OTHER } })
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('live post author mismatch -> 400', res, 400, 'ポスト作者')
}
{
  const id = 'lnkgone001'
  const rkey = 'rkgone'
  addRow(id)
  setRecord(rkey, comicValue(id, rkey))
  // No thread entry: the subject post does not exist.
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('subject post unavailable -> 502', res, 502)
}
{
  const id = 'lnkswap001'
  const rkey = 'rkswap'
  addRow(id, { original_post_uri: postUri('rkoriginal'), state: 'active' })
  setRecord(rkey, comicValue(id, rkey))
  setThreadPost(rkey)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse(
    'active link cannot be re-pointed at another thread -> 409',
    res,
    409,
    '異なるスレッド',
  )
}

console.log('--- request body / id limits (memory-DoS guards) ---')
{
  const res = await post('/api/manga/complete', {
    id: 'lnkbig0001',
    recordUri: 'x'.repeat(20 * 1024),
    recordCid: RECORD_CID,
  })
  await expectResponse('oversized JSON body -> 413', res, 413)
}
{
  const res = await post('/api/manga/complete', null, {
    rawBody: `{"id":"a","filler":"${'x'.repeat(20 * 1024)}`,
  })
  await expectResponse('oversized truncated raw body -> 413', res, 413)
}
{
  const res = await post('/api/manga/complete', {
    id: 'x'.repeat(100),
    recordUri: recUri('rkhugeid'),
    recordCid: RECORD_CID,
  })
  await expectResponse('over-long id -> 400', res, 400, 'id')
}
{
  const res = await post('/api/manga/complete', {
    id: 'abc/../def',
    recordUri: recUri('rkbadid'),
    recordCid: RECORD_CID,
  })
  await expectResponse('id with invalid characters -> 400', res, 400, 'id')
}
{
  // Malformed requests must consume the IP rate limit before body parsing.
  const ip = '198.51.100.88'
  const statuses = []
  for (let i = 0; i < 35; i += 1) {
    const res = await post('/api/manga/complete', null, { ip, rawBody: '{invalid' })
    statuses.push(res.status)
    await res.body?.cancel?.()
  }
  ok(
    'malformed bodies within the window -> 400',
    statuses.slice(0, 30).every((s) => s === 400),
    statuses.slice(0, 30).join(','),
  )
  ok(
    'malformed bodies beyond the window -> 429 (pre-parse IP limit)',
    statuses.slice(30).every((s) => s === 429),
    statuses.slice(30).join(','),
  )
}

console.log('--- /api/manga/complete concurrency (CAS) ---')
{
  // Hold both record fetches until both requests read the pending row.
  // This forces the compare-and-swap updates to compete for the same version.
  const id = 'lnkrace001'
  const rkA = 'rkracea'
  const rkB = 'rkraceb'
  addRow(id)
  setRecord(rkA, comicValue(id, rkA))
  setRecord(rkB, comicValue(id, rkB))
  setThreadPost(rkA)
  setThreadPost(rkB)
  const release = []
  fetchOverride = (url) => {
    if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
      const key = `${url.searchParams.get('repo')}|${url.searchParams.get('collection')}|${url.searchParams.get('rkey')}`
      return new Promise((resolve) => {
        release.push(() => resolve(Response.json(records.get(key))))
        if (release.length === 2) {
          for (const fn of release) {
            fn()
          }
        }
      })
    }
    return null
  }
  const [resA, resB] = await Promise.all([
    post('/api/manga/complete', { id, recordUri: recUri(rkA), recordCid: RECORD_CID }),
    post('/api/manga/complete', { id, recordUri: recUri(rkB), recordCid: RECORD_CID }),
  ])
  fetchOverride = null
  const statuses = [resA.status, resB.status].sort()
  ok(
    'concurrent completes: exactly one wins, one conflicts',
    statuses[0] === 200 && statuses[1] === 409,
    `${resA.status},${resB.status}`,
  )
  const loser = resA.status === 409 ? resA : resB
  const loserBody = await loser.json().catch(() => ({}))
  ok(
    'loser reports a conflict, not silent success',
    typeof loserBody.error === 'string' && loserBody.error.includes('競合'),
    JSON.stringify(loserBody),
  )
  const winnerRkey = resA.status === 200 ? rkA : rkB
  const row = db.rows.get(id)
  ok(
    'row bound to the winning subject only',
    row.state === 'active' && row.original_post_uri === postUri(winnerRkey),
    JSON.stringify(row),
  )
}

console.log('--- /api/manga/complete (legacy fallback) ---')
{
  const id = 'lnkleg0001'
  addRow(id)
  const res = await post('/api/manga/complete', { id, postUrl: postUri('rkleg1') })
  await expectResponse('legacy without service auth -> 401', res, 401)
}
{
  const id = 'lnkleg0002'
  addRow(id, { author_did: OTHER })
  const res = await post(
    '/api/manga/complete',
    { id, postUrl: postUri('rkleg2') },
    { auth: makeJwt() },
  )
  await expectResponse('legacy JWT for another author -> 403', res, 403, '作者本人')
}
{
  const id = 'lnkleg0003'
  const rkey = 'rkleg3'
  addRow(id)
  setThreadPost(rkey, { record: { text: '本文にリンクなし' } })
  const res = await post(
    '/api/manga/complete',
    { id, postUrl: postUri(rkey) },
    { auth: makeJwt() },
  )
  await expectResponse('pending + post text lacks viewer URL -> 403', res, 403, 'ポスト本文')
}
{
  const id = 'lnkleg0004'
  const rkey = 'rkleg4'
  addRow(id)
  setThreadPost(rkey, { record: { text: `読む: ${viewer(id)}` } })
  const res = await post(
    '/api/manga/complete',
    { id, postUrl: postUri(rkey) },
    { auth: makeJwt() },
  )
  const body = await expectResponse('legacy pending completion succeeds', res, 200)
  const row = db.rows.get(id)
  ok(
    'legacy row activated without record_cid',
    body.pending === true &&
      row.state === 'active' &&
      row.original_post_uri === postUri(rkey) &&
      row.record_cid === null,
    JSON.stringify(row),
  )
}

console.log('--- /api/manga/generate (existing-link reuse) ---')
{
  const rkey = 'rkgen1'
  setThreadPost(rkey, {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/img1.jpg' }],
    },
  })
  const first = await post(
    '/api/manga/generate',
    { postUrl: postUri(rkey), startSide: 'right' },
    { auth: makeJwt() },
  )
  const firstBody = await expectResponse('generate creates a link', first, 200)
  ok(
    'generate returns record facts',
    typeof firstBody.id === 'string' &&
      firstBody.rootUri === postUri(rkey) &&
      Array.isArray(firstBody.posts) &&
      firstBody.posts.length === 1 &&
      !firstBody.reused,
    JSON.stringify(firstBody),
  )
  const second = await post(
    '/api/manga/generate',
    { postUrl: postUri(rkey), startSide: 'right' },
    { auth: makeJwt() },
  )
  const secondBody = await expectResponse('regenerate reuses the row', second, 200)
  ok(
    'same id returned with reused flag',
    secondBody.id === firstBody.id && secondBody.reused === true,
    JSON.stringify(secondBody),
  )
}
{
  const rkey = 'rkgen2'
  setThreadPost(rkey, {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/img2.jpg' }],
    },
  })
  const res = await post(
    '/api/manga/generate',
    { postUrl: postUri(rkey), startSide: 'right' },
    { auth: makeJwt(OTHER, privOther) },
  )
  await expectResponse("generate for someone else's thread -> 403", res, 403, '作者本人')
}
{
  // No thread entry simulates a deleted or private root post.
  const res = await post(
    '/api/manga/generate',
    { postUrl: postUri('rkgengone'), startSide: 'right' },
    { auth: makeJwt() },
  )
  await expectResponse(
    'generate for deleted/private post -> 404',
    res,
    404,
    '削除されたか非公開',
  )
}

{
  const rkey = 'rkgentitle'
  setThreadPost(rkey, {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/title.jpg' }],
    },
  })
  const generate = async (name, title) => {
    const res = await post(
      '/api/manga/generate',
      { postUrl: postUri(rkey), startSide: 'right', title },
      { auth: makeJwt() },
    )
    return expectResponse(name, res, 200)
  }
  const created = await generate('generate with a title creates a link', '保存済み')
  ok(
    'new link has no title field',
    !created.reused && !('title' in created),
    JSON.stringify(created),
  )
  const titled = await generate('regenerate a titled link', '入力')
  ok(
    'reused link returns the stored title',
    titled.reused === true && titled.title === '保存済み',
    JSON.stringify(titled),
  )
  for (const title of [null, '']) {
    db.rows.set(created.id, { ...db.rows.get(created.id), title })
    const untitled = await generate('regenerate an untitled link', '入力')
    ok(
      `reused link with title ${JSON.stringify(title)} has no title field`,
      untitled.reused === true && !('title' in untitled),
      JSON.stringify(untitled),
    )
  }
  db.rows.delete(created.id)

  // Insert a competing link after the first lookup.
  const originalPrepare = db.prepare
  db.prepare = (sql) => {
    if (sql.startsWith('INSERT INTO manga_links')) {
      db.prepare = originalPrepare
      addRow('lnkgenrace', {
        state: 'active',
        original_post_uri: postUri(rkey),
        title: '先着',
      })
    }
    return originalPrepare.call(db, sql)
  }
  try {
    const raced = await generate('generate losing the insert race', '入力')
    ok(
      'race loser returns the stored title',
      raced.id === 'lnkgenrace' && raced.reused === true && raced.title === '先着',
      JSON.stringify(raced),
    )
  } finally {
    db.prepare = originalPrepare
  }
}

console.log('--- /api/manga/generate (published pending link) ---')
{
  const generate = async (name, rkey, text) => {
    setThreadPost(rkey, {
      record: { createdAt: '2026-08-01T00:00:00.000Z', text },
      embed: {
        $type: 'app.bsky.embed.images#view',
        images: [{ fullsize: 'https://cdn.example.com/pending.jpg' }],
      },
    })
    const res = await post(
      '/api/manga/generate',
      { postUrl: postUri(rkey) },
      { auth: makeJwt() },
    )
    return expectResponse(name, res, 200)
  }
  const linksFor = (rkey) =>
    db.rows.values().filter((row) => row.original_post_uri === postUri(rkey))

  const feedCalls = () => fetchLog.filter((u) => u.includes('getAuthorFeed')).length

  addRow('lnkgenpend', {
    title: '予約時の題名',
    start_side: 'left',
    created_at: now() - 600,
  })
  const pendingText = `新作です ${viewer('lnkgenpend')} (1/3)`
  feeds.set(AUTHOR, [
    feedPost('rkgenpend', pendingText, { createdAt: isoAt(now() - 300) }),
  ])
  const recovered = await generate(
    'generate from a post with a pending link',
    'rkgenpend',
    pendingText,
  )
  ok(
    'published pending link recovered with its title',
    recovered.id === 'lnkgenpend' &&
      recovered.reused === true &&
      recovered.title === '予約時の題名',
    JSON.stringify(recovered),
  )
  const stored = linksFor('rkgenpend')
  ok(
    'recovered link is the only row for the post',
    stored.length === 1 && stored[0].state === 'active' && stored[0].start_side === 'left',
    JSON.stringify(stored),
  )
  ok('post text not returned', !JSON.stringify(recovered).includes('新作です'))

  addRow('lnkgenact1', {
    state: 'active',
    original_post_uri: postUri('rkgenact'),
    created_at: now() - 600,
  })
  addRow('lnkgenact2', { created_at: now() })
  const beforeKept = feedCalls()
  const kept = await generate(
    'generate from a post with an active and a pending link',
    'rkgenact',
    viewer('lnkgenact2'),
  )
  ok(
    'active link kept over the pending one',
    kept.id === 'lnkgenact1' && db.rows.get('lnkgenact2').state === 'pending',
    JSON.stringify(kept),
  )
  ok('active link reused without a feed scan', feedCalls() === beforeKept)

  addRow('lnkgenold', { created_at: now() - 600 })
  addRow('lnkgennew', { created_at: now() })
  const twoText = `${viewer('lnkgenold')} ${viewer('lnkgennew')}`
  feeds.set(AUTHOR, [
    feedPost('rkgentwo', twoText, { createdAt: isoAt(now()) }),
    // Posts older than the reservation are ignored.
    feedPost('rkgenprior', twoText, { createdAt: isoAt(now() - 7200) }),
  ])
  const beforeNewest = feedCalls()
  const newest = await generate(
    'generate from a post with two pending links',
    'rkgentwo',
    twoText,
  )
  ok(
    'only the newest pending link activated',
    newest.id === 'lnkgennew' &&
      linksFor('rkgentwo').length === 1 &&
      db.rows.get('lnkgenold').state === 'pending',
    JSON.stringify(linksFor('rkgentwo')),
  )
  ok('one feed scan per request', feedCalls() - beforeNewest === 1)

  // A later post may quote the URL of an unfinished earlier episode.
  addRow('lnkgenep1', { title: '第1話', created_at: now() - 600 })
  const ep1Text = `第1話 ${viewer('lnkgenep1')}`
  const ep2Text = `第2話 前回はこちら ${viewer('lnkgenep1')}`
  setThreadPost('rkgenep1', {
    record: { text: ep1Text },
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/ep1.jpg' }],
    },
  })
  feeds.set(AUTHOR, [
    feedPost('rkgenep2', ep2Text, { createdAt: isoAt(now() - 60) }),
    feedPost('rkgenep1', ep1Text, { createdAt: isoAt(now() - 500) }),
  ])
  const quoting = await generate(
    'generate from a post quoting an earlier pending link',
    'rkgenep2',
    ep2Text,
  )
  ok(
    'quoting post gets a new link',
    quoting.id !== 'lnkgenep1' &&
      !quoting.reused &&
      linksFor('rkgenep2').length === 1 &&
      db.rows.get('lnkgenep1').state === 'pending',
    JSON.stringify(quoting),
  )
  const healed = await send('/api/manga/lnkgenep1', 'GET')
  const healedBody = await expectResponse('quoted link still self-repairs', healed, 200)
  ok(
    'quoted link bound to its original post',
    healedBody.originalPostUri === postUri('rkgenep1') &&
      db.rows.get('lnkgenep1').original_post_uri === postUri('rkgenep1'),
    JSON.stringify(healedBody),
  )

  addRow('lnkgenfail', { created_at: now() - 600 })
  fetchOverride = (url) =>
    url.pathname.endsWith('getAuthorFeed')
      ? Response.json({ error: 'InternalServerError' }, { status: 500 })
      : null
  const unscanned = await generate(
    'generate survives a failed feed scan',
    'rkgenfail',
    viewer('lnkgenfail'),
  )
  fetchOverride = null
  ok(
    'failed scan leaves the reservation pending',
    unscanned.id !== 'lnkgenfail' &&
      !unscanned.reused &&
      linksFor('rkgenfail').length === 1 &&
      db.rows.get('lnkgenfail').state === 'pending',
    JSON.stringify(unscanned),
  )

  // Other requests may change the links during the scan.
  const generateDuring = async (name, rkey, id, change) => {
    addRow(id, { created_at: now() - 600 })
    feeds.set(AUTHOR, [
      feedPost(rkey, viewer(id), { createdAt: isoAt(now() - 300) }),
    ])
    fetchOverride = (url) => {
      if (url.pathname.endsWith('getAuthorFeed')) {
        change()
      }
      return null
    }
    const body = await generate(name, rkey, viewer(id))
    fetchOverride = null
    return body
  }
  const activate = (id, rkey) =>
    addRow(id, { state: 'active', original_post_uri: postUri(rkey) })

  const repaired = await generateDuring(
    'generate survives a concurrent viewer repair',
    'rkgenrepr',
    'lnkgenrepr',
    () => activate('lnkgenrepr', 'rkgenrepr'),
  )
  ok(
    'concurrently repaired link reused',
    repaired.id === 'lnkgenrepr' &&
      repaired.reused === true &&
      linksFor('rkgenrepr').length === 1,
    JSON.stringify(repaired),
  )

  const rivaled = await generateDuring(
    'generate survives a concurrent link for the same post',
    'rkgenrivl',
    'lnkgenrivl',
    () => activate('lnkgenwin', 'rkgenrivl'),
  )
  ok(
    'concurrent link reused without a second active link',
    rivaled.id === 'lnkgenwin' &&
      rivaled.reused === true &&
      linksFor('rkgenrivl').length === 1 &&
      db.rows.get('lnkgenrivl').state === 'pending',
    JSON.stringify(rivaled),
  )

  const rebound = await generateDuring(
    'generate survives a concurrent bind to another post',
    'rkgenbind',
    'lnkgenbind',
    () => activate('lnkgenbind', 'rkgenelse'),
  )
  ok(
    'concurrently bound link not rebound',
    rebound.id !== 'lnkgenbind' &&
      !rebound.reused &&
      db.rows.get('lnkgenbind').original_post_uri === postUri('rkgenelse'),
    JSON.stringify(rebound),
  )

  addRow('lnkgenothr', { author_did: OTHER })
  const own = await generate(
    "generate from a post quoting another author's link",
    'rkgenothr',
    viewer('lnkgenothr'),
  )
  ok(
    "another author's pending link untouched",
    own.id !== 'lnkgenothr' &&
      !own.reused &&
      db.rows.get('lnkgenothr').original_post_uri === 'pending',
    JSON.stringify(own),
  )
}

console.log('--- /api/manga/generate (canonical post URI) ---')
{
  // The AppView resolves handle-form at:// URIs; only its DID-form URI may be stored.
  const rkey = 'rkgenh1'
  const handleUri = `at://alice.example.com/app.bsky.feed.post/${rkey}`
  setThreadPost(rkey, {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/imgh1.jpg' }],
    },
  })
  threads.set(handleUri, threads.get(postUri(rkey)))
  const first = await post(
    '/api/manga/generate',
    { postUrl: handleUri, startSide: 'right' },
    { auth: makeJwt() },
  )
  const firstBody = await expectResponse(
    'generate accepts a handle-form at:// URI',
    first,
    200,
  )
  const row = db.rows.get(firstBody.id)
  ok(
    'DID-form URI stored and returned for a handle-form input',
    row?.original_post_uri === postUri(rkey) &&
      firstBody.rootUri === postUri(rkey) &&
      firstBody.rootCid === SUBJECT_CID,
    JSON.stringify({ body: firstBody, row }),
  )
  const second = await post(
    '/api/manga/generate',
    { postUrl: postUri(rkey), startSide: 'right' },
    { auth: makeJwt() },
  )
  const secondBody = await expectResponse(
    'DID-form request for the same post',
    second,
    200,
  )
  ok(
    'URI spellings share one link',
    secondBody.id === firstBody.id && secondBody.reused === true,
    JSON.stringify(secondBody),
  )
}
{
  // A canonical URI outside the caller's repo must never be stored.
  const rkey = 'rkgenh2'
  const handleUri = `at://alice.example.com/app.bsky.feed.post/${rkey}`
  threads.set(handleUri, {
    uri: postUri(rkey, OTHER),
    cid: SUBJECT_CID,
    author: { did: AUTHOR },
    record: { createdAt: '2026-08-01T00:00:00.000Z', text: '' },
    replyCount: 0,
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/imgh2.jpg' }],
    },
  })
  const before = db.rows.size
  const res = await post(
    '/api/manga/generate',
    { postUrl: handleUri, startSide: 'right' },
    { auth: makeJwt() },
  )
  await expectResponse('canonical URI in another repo -> 403', res, 403, '作者本人')
  ok('no row stored for a foreign canonical URI', db.rows.size === before)
}
{
  const rkey = 'rkgenenc'
  setThreadPost(rkey, {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/enc.jpg' }],
    },
  })
  const encoded = await post(
    '/api/manga/generate',
    { postUrl: `https://bsky.app/profile/${encodeURIComponent(AUTHOR)}/post/${rkey}` },
    { auth: makeJwt() },
  )
  const body = await expectResponse('percent-encoded DID in a post URL accepted', encoded, 200)
  ok('encoded DID resolves to the DID-form URI', body.rootUri === postUri(rkey))
  await post(
    '/api/manga/generate',
    { postUrl: `https://bsky.app/profile/${encodeURIComponent(AUTHOR)}%2Fx/post/${rkey}` },
    { auth: makeJwt() },
  )
  ok(
    'other escapes in the actor stay encoded',
    new URL(fetchLog.at(-1)).searchParams.get('uri') === postUri(rkey, `${AUTHOR}%2Fx`),
    fetchLog.at(-1),
  )
}

console.log('--- /api/manga/complete rate limiting ---')
{
  const ip = '198.51.100.77'
  const statuses = []
  for (let i = 0; i < 35; i += 1) {
    const res = await post(
      '/api/manga/complete',
      { id: 'lnkratelim', recordUri: recUri('rkratelim'), recordCid: RECORD_CID },
      { ip },
    )
    statuses.push(res.status)
    await res.body?.cancel?.()
  }
  const first30 = statuses.slice(0, 30)
  const rest = statuses.slice(30)
  ok(
    'first 30 attempts not rate limited',
    first30.every((s) => s !== 429),
    first30.join(','),
  )
  ok(
    'attempts beyond the window limit -> 429',
    rest.every((s) => s === 429),
    rest.join(','),
  )
  // IP and link limits must apply independently.
  const fromFreshIp = async () => {
    const res = await post('/api/manga/complete', {
      id: 'lnkratelim',
      recordUri: recUri('rkratelim'),
      recordCid: RECORD_CID,
    })
    return res.status
  }
  // The first IP used 30 of the link's 150 attempts.
  const spread = []
  for (let i = 0; i < 120; i += 1) {
    spread.push(await fromFreshIp())
  }
  ok(
    'one exhausted IP does not block the link for others',
    spread.every((s) => s !== 429),
    spread.join(','),
  )
  ok('link id limited after 150 attempts across IPs', (await fromFreshIp()) === 429)
  const sameIpFreshLink = await post(
    '/api/manga/complete',
    { id: 'lnkratelimb', recordUri: recUri('rkratelim'), recordCid: RECORD_CID },
    { ip },
  )
  ok('exhausted IP limited even for a fresh link id', sameIpFreshLink.status === 429)
  const unrelated = await post('/api/manga/complete', {
    id: 'lnkratelimc',
    recordUri: recUri('rkratelim'),
    recordCid: RECORD_CID,
  })
  ok('fresh IP + fresh link id not limited', unrelated.status !== 429, String(unrelated.status))
}
{
  const junk = async (id, count, ip) => {
    for (let i = 0; i < count; i += 1) {
      const res = await post(
        '/api/manga/complete',
        { id, recordUri: 'x', recordCid: 'x' },
        { ip },
      )
      await res.body?.cancel?.()
    }
  }
  const recordId = 'lnkjunkrec'
  addRow(recordId)
  setRecord('rkjunkrec', comicValue(recordId, 'rkjunkrec'))
  setThreadPost('rkjunkrec')
  await junk(recordId, 40, '198.51.100.78')
  const byRecord = await post('/api/manga/complete', {
    id: recordId,
    recordUri: recUri('rkjunkrec'),
    recordCid: RECORD_CID,
  })
  await expectResponse('record completion survives junk from another IP', byRecord, 200)

  const legacyId = 'lnkjunkleg'
  addRow(legacyId)
  setThreadPost('rkjunkleg', { record: { text: viewer(legacyId) } })
  await junk(legacyId, 151)
  const byPost = await post(
    '/api/manga/complete',
    { id: legacyId, postUrl: postUri('rkjunkleg') },
    { auth: makeJwt() },
  )
  await expectResponse('legacy completion ignores the link limit', byPost, 200)
}
{
  const malformed = async (ip) =>
    (await post('/api/manga/complete', null, { ip, rawBody: '{invalid' })).status
  const statuses = []
  for (let i = 1; i <= 31; i += 1) {
    const host = i.toString(16)
    statuses.push(
      await malformed(
        i % 2 ? `2001:db8:1:2::${host}` : `2001:0DB8:0001:0002:0:0:0:${host}`,
      ),
    )
  }
  ok(
    'addresses in one IPv6 /64 share the IP limit',
    statuses.slice(0, 30).every((s) => s === 400) && statuses[30] === 429,
    statuses.join(','),
  )
  ok('another /64 not limited', (await malformed('2001:db8:1:3::1')) === 400)

  const short = []
  for (let i = 1; i <= 31; i += 1) {
    short.push(await malformed(i % 2 ? `2001:db8::${i}` : `2001:db8:0:0:1::${i}`))
  }
  ok('compressed prefix groups count as zeros', short[30] === 429, short.join(','))

  const mapped = []
  for (let i = 0; i < 31; i += 1) {
    mapped.push(await malformed('::ffff:198.51.100.90'))
  }
  ok(
    'IPv4-mapped addresses limited separately',
    mapped[30] === 429 && (await malformed('::ffff:198.51.100.91')) === 400,
    mapped.join(','),
  )
}

console.log('--- /api/manage/links (list) ---')
{
  const res = await send('/api/manage/links', 'GET')
  await expectResponse('list without service auth -> 401', res, 401)
}
{
  addRow('lnkmg00001', {
    state: 'active',
    original_post_uri: postUri('rkmg1'),
    created_at: 100,
    title: '一冊目',
  })
  addRow('lnkmg00002', {
    state: 'active',
    original_post_uri: postUri('rkmg2'),
    created_at: 200,
    record_cid: RECORD_CID,
    start_side: 'left',
  })
  addRow('lnkmgother', {
    author_did: OTHER,
    state: 'active',
    original_post_uri: postUri('rkmgo', OTHER),
    created_at: 300,
  })
  // Quota expiry after 24 hours must not shorten the 180-day repair window.
  addRow('lnkmgpendf', { created_at: now() })
  addRow('lnkmgpendx', { created_at: 100 })
  addRow('lnkmgpendm', { created_at: now() - 2 * 24 * 60 * 60 })
  const res = await send('/api/manage/links', 'GET', { auth: makeJwt() })
  const body = await expectResponse('list returns own links', res, 200)
  const ids = (body.links ?? []).map((l) => l.id)
  ok("another author's rows excluded", !ids.includes('lnkmgother'), ids.join(','))
  ok(
    'own rows listed newest first',
    ids.includes('lnkmg00001') &&
      ids.includes('lnkmg00002') &&
      ids.indexOf('lnkmg00002') < ids.indexOf('lnkmg00001'),
    ids.join(','),
  )
  const item = (body.links ?? []).find((l) => l.id === 'lnkmg00002')
  ok(
    'list item carries metadata + viewerUrl',
    item &&
      item.recordCid === RECORD_CID &&
      item.startSide === 'left' &&
      item.state === 'active' &&
      item.createdAt === 200 &&
      item.viewerUrl === viewer('lnkmg00002'),
    JSON.stringify(item),
  )
  const pendingItem = (body.links ?? []).find((l) => l.id === 'lnkmgpendf')
  ok(
    'fresh pending rows are listed (cleanup targets)',
    pendingItem?.state === 'pending',
    ids.join(','),
  )
  ok(
    'expired pending rows are purged by the list request',
    !ids.includes('lnkmgpendx') && !db.rows.has('lnkmgpendx'),
    ids.join(','),
  )
  ok(
    'mid-age pending survives the purge (repair window)',
    ids.includes('lnkmgpendm') && db.rows.has('lnkmgpendm'),
    ids.join(','),
  )
}

console.log('--- /api/manage/links/:id (delete) ---')
{
  const res = await send('/api/manage/links/lnkmg00001', 'DELETE')
  await expectResponse('delete without service auth -> 401', res, 401)
  ok('row untouched without auth', db.rows.has('lnkmg00001'))
}
{
  const res = await send('/api/manage/links/lnkmgother', 'DELETE', {
    auth: makeJwt(),
  })
  await expectResponse("delete another author's link -> 404", res, 404)
  ok("another author's row not deleted", db.rows.has('lnkmgother'))
}
{
  const res = await send(
    `/api/manage/links/${encodeURIComponent('bad id!')}`,
    'DELETE',
    { auth: makeJwt() },
  )
  await expectResponse('malformed id -> 400', res, 400, 'id')
}
{
  const res = await send('/api/manage/links/lnkmg00001', 'DELETE', {
    auth: makeJwt(),
  })
  const body = await expectResponse('delete own link succeeds', res, 200)
  ok('row removed', body.ok === true && !db.rows.has('lnkmg00001'))
  const again = await send('/api/manage/links/lnkmg00001', 'DELETE', {
    auth: makeJwt(),
  })
  await expectResponse('deleting the same link again -> 404', again, 404)
}

console.log('--- /api/manage/links/:id/record (record-only detach) ---')
{
  const res = await send(
    `/api/manage/links/lnkmg00002/record?expectedCid=${RECORD_CID}`,
    'DELETE',
  )
  await expectResponse('record detach without service auth -> 401', res, 401)
  ok(
    'record_cid untouched without auth',
    db.rows.get('lnkmg00002').record_cid === RECORD_CID,
  )
}
{
  const res = await send('/api/manage/links/lnkmg00002/record', 'DELETE', {
    auth: makeJwt(),
  })
  await expectResponse('detach without expectedCid -> 400', res, 400, 'expectedCid')
}
{
  addRow('lnkdetach1', {
    author_did: OTHER,
    state: 'active',
    original_post_uri: postUri('rkdet1', OTHER),
    record_cid: RECORD_CID,
  })
  const res = await send(
    `/api/manage/links/lnkdetach1/record?expectedCid=${RECORD_CID}`,
    'DELETE',
    { auth: makeJwt() },
  )
  await expectResponse("detach another author's record -> 404", res, 404)
  ok(
    "another author's record_cid untouched",
    db.rows.get('lnkdetach1').record_cid === RECORD_CID,
  )
}
{
  const res = await send(
    `/api/manage/links/lnkmg00002/record?expectedCid=${WRONG_CID}`,
    'DELETE',
    { auth: makeJwt() },
  )
  await expectResponse('detach with stale expectedCid -> 409', res, 409, '競合')
  ok(
    'record_cid survives a stale detach',
    db.rows.get('lnkmg00002').record_cid === RECORD_CID,
  )
}
{
  const res = await send(
    `/api/manage/links/lnkmg00002/record?expectedCid=${RECORD_CID}`,
    'DELETE',
    { auth: makeJwt() },
  )
  const body = await expectResponse('own record detached', res, 200)
  const row = db.rows.get('lnkmg00002')
  ok(
    'record_cid cleared, link row kept',
    body.ok === true && row && row.record_cid === null && row.state === 'active',
    JSON.stringify(row),
  )
  const again = await send(
    `/api/manage/links/lnkmg00002/record?expectedCid=${RECORD_CID}`,
    'DELETE',
    { auth: makeJwt() },
  )
  await expectResponse('repeated detach succeeds', again, 200)
}

console.log('--- record edit sync (manager save via record-mode /complete) ---')
{
  const NEW_CID = 'bafyreieditedaaaaaaaaaaaa'
  const id = 'lnkedit001'
  const rkey = 'rkedit'
  addRow(id, {
    state: 'active',
    original_post_uri: postUri(rkey),
    record_cid: RECORD_CID,
    title: '旧タイトル',
    start_side: 'right',
  })
  setRecord(
    rkey,
    comicValue(id, rkey, { title: '新タイトル', startSide: 'left' }),
    NEW_CID,
  )
  setThreadPost(rkey)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: NEW_CID,
  })
  const body = await expectResponse('edited record accepted', res, 200)
  const row = db.rows.get(id)
  ok(
    'D1 synced to the new record version',
    body.recordCid === NEW_CID &&
      row.record_cid === NEW_CID &&
      row.title === '新タイトル' &&
      row.start_side === 'left',
    JSON.stringify(row),
  )
}
{
  const id = 'lnkattach1'
  const rkey = 'rkattach'
  addRow(id, {
    state: 'active',
    original_post_uri: postUri(rkey),
    record_cid: null,
  })
  setRecord(rkey, comicValue(id, rkey, { title: '後付けタイトル' }))
  setThreadPost(rkey)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('record attached to legacy link', res, 200)
  const row = db.rows.get(id)
  ok(
    'legacy row gains record metadata',
    row.record_cid === RECORD_CID &&
      row.title === '後付けタイトル' &&
      row.original_post_uri === postUri(rkey),
    JSON.stringify(row),
  )
}
{
  const id = 'lnkrebind1'
  const rkeyOld = 'rkrebold'
  const rkeyNew = 'rkrebnew'
  addRow(id, {
    state: 'active',
    original_post_uri: postUri(rkeyOld),
    record_cid: null,
  })
  setRecord(rkeyNew, comicValue(id, rkeyNew))
  setThreadPost(rkeyNew)
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkeyNew),
    recordCid: RECORD_CID,
  })
  await expectResponse('record for another thread -> 409', res, 409, '異なるスレッド')
}

console.log('--- pending lazy self-repair (viewer GET) ---')
{
  const id = 'lnkrepair1'
  const rkey = 'rkrepair1'
  addRow(id, { created_at: now() - 600 })
  feeds.set(AUTHOR, [
    feedPost('rkrepairx', '関係ないポスト'),
    feedPost(rkey, `新作です ${viewer(id)} (1/3)`, { createdAt: isoAt(now() - 300) }),
  ])
  setThreadPost(rkey, {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/page1.jpg' }],
    },
  })
  const res = await send(`/api/manga/${id}`, 'GET')
  const body = await expectResponse('published pending link self-repairs on view', res, 200)
  const row = db.rows.get(id)
  ok(
    'row activated and bound to the root post',
    row.state === 'active' &&
      row.original_post_uri === postUri(rkey) &&
      body.originalPostUri === postUri(rkey),
    JSON.stringify(row),
  )
  const feedCalls = () => fetchLog.filter((u) => u.includes('getAuthorFeed')).length
  const afterRepair = feedCalls()
  ok(
    'repair scan excludes replies',
    fetchLog
      .filter((u) => u.includes('getAuthorFeed'))
      .every((u) => new URL(u).searchParams.get('filter') === 'posts_no_replies'),
  )
  const res2 = await send(`/api/manga/${id}`, 'GET')
  await expectResponse('repaired link serves normally afterwards', res2, 200)
  ok('no further feed scans once active', feedCalls() === afterRepair)
}
{
  // Only an original root post with images proves ownership of the pending link.
  const id = 'lnkrepair2'
  addRow(id, { created_at: now() - 600 })
  feeds.set(AUTHOR, [
    feedPost('rkrepReply', `読んでね ${viewer(id)}`, {
      reply: true,
      createdAt: isoAt(now() - 300),
    }),
    feedPost('rkrepText', `読んでね ${viewer(id)}`, {
      noImage: true,
      createdAt: isoAt(now() - 300),
    }),
    feedPost('rkrepBoost', `拡散 ${viewer(id)}`, {
      reason: true,
      createdAt: isoAt(now() - 300),
    }),
  ])
  const res = await send(`/api/manga/${id}`, 'GET')
  await expectResponse('decoy posts never bind', res, 404, '完了していません')
  ok('row still pending after decoys', db.rows.get(id).state === 'pending')
}
{
  // A later share can also contain images and the viewer URL.
  const id = 'lnkrepair3'
  const rkeyRoot = 'rkrep3root'
  addRow(id, { created_at: now() - 7200 })
  feeds.set(AUTHOR, [
    feedPost('rkrep3share', `もう読みましたか ${viewer(id)}`, {
      createdAt: isoAt(now() - 100),
    }),
    feedPost(rkeyRoot, `本編 ${viewer(id)} (1/5)`, {
      createdAt: isoAt(now() - 7000),
    }),
  ])
  setThreadPost(rkeyRoot, {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/root.jpg' }],
    },
  })
  const res = await send(`/api/manga/${id}`, 'GET')
  await expectResponse('oldest qualifying post wins', res, 200)
  ok(
    'bound to the original root, not the later share',
    db.rows.get(id).original_post_uri === postUri(rkeyRoot),
  )
}
{
  const id = 'lnkrepair4'
  addRow(id, { created_at: now() - 600 })
  feeds.set(AUTHOR, [])
  const feedCalls = () => fetchLog.filter((u) => u.includes('getAuthorFeed')).length
  const before = feedCalls()
  for (let i = 0; i < 5; i += 1) {
    const res = await send(`/api/manga/${id}`, 'GET')
    await res.body?.cancel?.()
  }
  ok('repair scans rate limited per link (3/window)', feedCalls() - before === 3, String(feedCalls() - before))

  const beforeIpv6 = feedCalls()
  for (let i = 1; i <= 5; i += 1) {
    addRow(`lnkrepv6${i}`, { created_at: now() - 600 })
    const res = await send(`/api/manga/lnkrepv6${i}`, 'GET', { ip: `2001:db8:5:6::${i}` })
    await res.body?.cancel?.()
  }
  ok(
    'repair scans rate limited per IPv6 /64 (3/window)',
    feedCalls() - beforeIpv6 === 3,
    String(feedCalls() - beforeIpv6),
  )
}

console.log('--- viewer GET (thread walk) ---')
{
  // 23 posts span three depth-capped responses and mix every image embed.
  const embedFor = (i) => {
    const url = (n) => `https://cdn.example.com/walk-${i}-${n}.jpg`
    if (i % 3 === 0) {
      return {
        $type: 'app.bsky.embed.images#view',
        images: [{ fullsize: url(0), thumb: 'https://cdn.example.com/thumb.jpg' }],
      }
    }
    const gallery = {
      $type: 'app.bsky.embed.gallery#view',
      items: [0, 1].map((n) => ({
        fullsize: url(n),
        thumbnail: 'https://cdn.example.com/thumb.jpg',
      })),
    }
    return i % 3 === 1
      ? gallery
      : { $type: 'app.bsky.embed.recordWithMedia#view', media: gallery }
  }
  const at = (i, seconds = 0) =>
    new Date(Date.UTC(2026, 7, 1, 0, i, seconds)).toISOString()
  const rkeys = Array.from({ length: 23 }, (_, i) => `rkwalk${i}`)
  const expected = []
  rkeys.forEach((rkey, i) => {
    const embed = embedFor(i)
    expected.push(...(embed.images ?? embed.items ?? embed.media.items).map((x) => x.fullsize))
    setThreadPost(rkey, { indexedAt: at(i), embed })
    if (i > 0) {
      threadReplies.set(postUri(rkeys[i - 1]), [postUri(rkey)])
    }
  })
  // Decoys: an earlier reply by someone else and a later reply by the author.
  const image = (name) => ({
    $type: 'app.bsky.embed.images#view',
    images: [{ fullsize: `https://cdn.example.com/${name}.jpg` }],
  })
  const otherReply = postUri('rkwalkother', OTHER)
  threads.set(otherReply, {
    uri: otherReply,
    cid: SUBJECT_CID,
    author: { did: OTHER },
    record: { text: '' },
    indexedAt: at(0, 1),
    embed: image('other'),
  })
  setThreadPost('rkwalklate', { indexedAt: at(59), embed: image('late') })
  threadReplies.set(postUri(rkeys[0]), [
    postUri('rkwalklate'),
    otherReply,
    postUri(rkeys[1]),
  ])
  addRow('lnkwalk1', { state: 'active', original_post_uri: postUri(rkeys[0]) })
  const before = fetchLog.length
  const res = await send('/api/manga/lnkwalk1', 'GET')
  const body = await expectResponse('multi-post thread served', res, 200)
  ok(
    'pages follow the author chain in order across embed types',
    JSON.stringify(body.pages) === JSON.stringify(expected),
    JSON.stringify(body.pages),
  )
  ok(
    'depth-capped thread continued from its tail',
    fetchLog.slice(before).filter((u) => u.includes('getPostThread')).length === 3,
  )
  ok('unlabelled thread is not sensitive', body.hasSensitive === false)
}
{
  // Labels on any reply apply to the whole comic; negated labels do not.
  const view = async (id, replyOverrides) => {
    setThreadPost(`${id}root`)
    setThreadPost(`${id}reply`, replyOverrides)
    threadReplies.set(postUri(`${id}root`), [postUri(`${id}reply`)])
    addRow(id, { state: 'active', original_post_uri: postUri(`${id}root`) })
    return (await send(`/api/manga/${id}`, 'GET')).json()
  }
  const moderated = await view('lnklabel1', { labels: [{ val: 'porn' }] })
  ok('moderation label on a reply marks the comic sensitive', moderated.hasSensitive === true)
  const selfLabelled = await view('lnklabel2', {
    record: {
      text: '',
      labels: {
        $type: 'com.atproto.label.defs#selfLabels',
        values: [{ val: 'sexual' }],
      },
    },
  })
  ok('self label on a reply marks the comic sensitive', selfLabelled.hasSensitive === true)
  const negated = await view('lnklabel3', { labels: [{ val: 'porn', neg: true }] })
  ok('negated label ignored', negated.hasSensitive === false)
}

console.log('--- viewer GET (cache key / id validation) ---')
{
  const id = 'lnkcache01'
  const rkey = 'rkcache1'
  addRow(id, { state: 'active', original_post_uri: postUri(rkey) })
  setThreadPost(rkey, {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/cache1.jpg' }],
    },
  })
  // Replace the always-miss cache with a real store for this block.
  const noCache = globalThis.caches
  const stored = new Map()
  globalThis.caches = {
    default: {
      async match(request) {
        return stored.get(request.url)?.clone()
      },
      async put(request, response) {
        stored.set(request.url, response)
      },
    },
  }
  try {
    const threadCalls = () =>
      fetchLog.filter((u) => u.includes('getPostThread')).length
    const res1 = await send(`/api/manga/${id}?x=1`, 'GET')
    await expectResponse('viewer GET with a query string', res1, 200)
    const afterFirst = threadCalls()
    const res2 = await send(`/api/manga/${id}?x=2`, 'GET')
    const body2 = await expectResponse('different query string still served', res2, 200)
    ok(
      'query string cannot bypass the viewer cache',
      threadCalls() === afterFirst && body2.id === id,
      String(threadCalls() - afterFirst),
    )
    ok(
      'cache keyed on the bare path',
      stored.size === 1 && [...stored.keys()][0].endsWith(`/api/manga/${id}`),
      JSON.stringify([...stored.keys()]),
    )

    const goneId = 'lnkcachegn'
    addRow(goneId, { state: 'active', original_post_uri: postUri('rkcachegone') })
    const beforeGone = threadCalls()
    const gone1 = await send(`/api/manga/${goneId}`, 'GET')
    const goneCacheControl = gone1.headers.get('Cache-Control')
    await expectResponse('viewer GET of a deleted post', gone1, 404, '元の投稿が削除')
    const gone2 = await send(`/api/manga/${goneId}`, 'GET')
    await expectResponse('repeat GET of a deleted post', gone2, 404, '元の投稿が削除')
    ok(
      'deleted-post 404 cached for 10 seconds',
      threadCalls() - beforeGone === 1 &&
        goneCacheControl === 'public, max-age=0, s-maxage=10',
      `${threadCalls() - beforeGone} calls, ${goneCacheControl}`,
    )

    stored.clear()
    addRow('lnkcachepd')
    const pendingRes = await send('/api/manga/lnkcachepd', 'GET')
    await expectResponse('viewer GET of a pending link', pendingRes, 404, '完了していません')
    const unknownRes = await send('/api/manga/lnkcacheun', 'GET')
    await expectResponse('viewer GET of an unknown link', unknownRes, 404, '見つかりません')
    fetchOverride = () => new Response('upstream error', { status: 503 })
    const failedRes = await send(`/api/manga/${goneId}`, 'GET')
    fetchOverride = null
    await expectResponse('viewer GET during an upstream failure', failedRes, 502)
    ok('other viewer errors not cached', stored.size === 0, JSON.stringify([...stored.keys()]))

    const allowedOrigin = async (path, method, origin) => {
      const res = await app.request(
        path,
        {
          method,
          headers: {
            Origin: origin,
            'CF-Connecting-IP': nextIp(),
            ...(method === 'OPTIONS' ? { 'Access-Control-Request-Method': 'DELETE' } : {}),
          },
        },
        env,
        ctx,
      )
      return res.headers.get('Access-Control-Allow-Origin')
    }
    const foreign = 'https://client.example'
    const viewerPath = `/api/manga/${id}`
    const uncachedOrigin = await allowedOrigin(viewerPath, 'GET', 'https://skybind.blue')
    const beforeHit = threadCalls()
    const cachedOrigin = await allowedOrigin(viewerPath, 'GET', foreign)
    ok(
      'viewer GET readable from any origin, cached or not',
      uncachedOrigin === '*' && cachedOrigin === '*' && threadCalls() === beforeHit,
      `${uncachedOrigin}, ${cachedOrigin}`,
    )
    const closed = [
      await allowedOrigin('/api/manage/links', 'GET', foreign),
      await allowedOrigin('/api/manage/links', 'OPTIONS', foreign),
      await allowedOrigin('/api/manga/reserve', 'POST', foreign),
      await allowedOrigin('/api/manga/reserve', 'OPTIONS', foreign),
    ]
    ok(
      'other routes closed to foreign origins',
      closed.every((value) => value === null),
      JSON.stringify(closed),
    )
  } finally {
    globalThis.caches = noCache
  }
}
{
  // IDs outside the link ID alphabet cannot exist; answer without a DB lookup.
  const originalPrepare = db.prepare
  let prepared = 0
  db.prepare = (sql) => {
    prepared += 1
    return originalPrepare.call(db, sql)
  }
  try {
    const tooLong = await send(`/api/manga/${'a'.repeat(33)}`, 'GET')
    await expectResponse('over-long link id -> 404', tooLong, 404, '見つかりません')
    const badChars = await send('/api/manga/bad.id', 'GET')
    await expectResponse('link id with invalid characters -> 404', badChars, 404, '見つかりません')
    ok('malformed ids never reach the DB', prepared === 0, String(prepared))
  } finally {
    db.prepare = originalPrepare
  }
}

console.log('--- completion and repair races ---')
const imageEmbed = {
  $type: 'app.bsky.embed.images#view',
  images: [{ fullsize: 'https://cdn.example.com/race.jpg' }],
}
// Run a callback once, just before the first matching upstream response.
const interleave = (pathname, callback) => {
  fetchOverride = (url) => {
    if (!url.pathname.endsWith(pathname)) {
      return null
    }
    fetchOverride = null
    return (async () => {
      await callback()
      return globalThis.fetch(url)
    })()
  }
}
{
  const id = 'lnkheal001'
  const rkey = 'rkheal1'
  addRow(id, { created_at: now() - 600 })
  setRecord(rkey, comicValue(id, rkey, { title: '題名', startSide: 'left' }))
  setThreadPost(rkey, { embed: imageEmbed })
  feeds.set(AUTHOR, [feedPost(rkey, viewer(id), { createdAt: isoAt(now() - 300) })])
  let viewed = 0
  interleave('getRecord', async () => {
    viewed = (await send(`/api/manga/${id}`, 'GET')).status
  })
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('record completion survives a viewer repair', res, 200)
  const row = db.rows.get(id)
  ok(
    'record metadata stored after the repair',
    viewed === 200 && row.record_cid === RECORD_CID && row.title === '題名',
    JSON.stringify({ viewed, row }),
  )
}
{
  const id = 'lnkheal002'
  const rkey = 'rkheal2'
  addRow(id, { created_at: now() - 600 })
  setThreadPost(rkey, { embed: imageEmbed, record: { text: viewer(id) } })
  feeds.set(AUTHOR, [feedPost(rkey, viewer(id), { createdAt: isoAt(now() - 300) })])
  let viewed = 0
  interleave('getPostThread', async () => {
    viewed = (await send(`/api/manga/${id}`, 'GET')).status
  })
  const res = await post(
    '/api/manga/complete',
    { id, postUrl: postUri(rkey) },
    { auth: makeJwt() },
  )
  await expectResponse('legacy completion survives a viewer repair', res, 200)
  ok('viewer repaired the link first', viewed === 200, String(viewed))
}
{
  const id = 'lnkheal003'
  const rkey = 'rkheal3'
  addRow(id)
  setThreadPost(rkey, { record: { text: viewer(id) } })
  interleave('getPostThread', async () => {
    db.rows.set(id, {
      ...db.rows.get(id),
      state: 'active',
      original_post_uri: postUri('rkheal3b'),
    })
  })
  const res = await post(
    '/api/manga/complete',
    { id, postUrl: postUri(rkey) },
    { auth: makeJwt() },
  )
  await expectResponse('legacy completion cannot rebind another post', res, 409, '競合')
  ok(
    'concurrent binding kept',
    db.rows.get(id).original_post_uri === postUri('rkheal3b'),
  )
}
{
  const id = 'lnkheal007'
  const rkey = 'rkheal7'
  addRow(id)
  setRecord(rkey, comicValue(id, rkey))
  setThreadPost(rkey)
  interleave('getRecord', async () => {
    db.rows.set(id, {
      ...db.rows.get(id),
      state: 'active',
      original_post_uri: postUri('rkheal7b'),
    })
  })
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('record completion cannot rebind another post', res, 409, '競合')
  ok(
    'concurrent binding kept in record mode',
    db.rows.get(id).original_post_uri === postUri('rkheal7b'),
  )
}
{
  const id = 'lnkheal008'
  const rkey = 'rkheal8'
  addRow(id, { state: 'active', original_post_uri: postUri(rkey) })
  setRecord(rkey, comicValue(id, rkey, { title: '古い題名' }))
  setThreadPost(rkey)
  interleave('getPostThread', async () => {
    db.rows.set(id, { ...db.rows.get(id), record_cid: WRONG_CID, title: '新しい題名' })
  })
  const res = await post('/api/manga/complete', {
    id,
    recordUri: recUri(rkey),
    recordCid: RECORD_CID,
  })
  await expectResponse('record completion cannot overwrite a newer record', res, 409, '競合')
  const row = db.rows.get(id)
  ok(
    'newer record metadata kept',
    row.record_cid === WRONG_CID && row.title === '新しい題名',
    JSON.stringify(row),
  )
}
{
  const id = 'lnkheal004'
  const rkey = 'rkheal4'
  addRow(id, { created_at: now() - 600 })
  setRecord(rkey, comicValue(id, rkey, { title: '先着' }))
  setThreadPost(rkey, { embed: imageEmbed })
  feeds.set(AUTHOR, [feedPost(rkey, viewer(id), { createdAt: isoAt(now() - 300) })])
  let completed = 0
  interleave('getAuthorFeed', async () => {
    completed = (
      await post('/api/manga/complete', {
        id,
        recordUri: recUri(rkey),
        recordCid: RECORD_CID,
      })
    ).status
  })
  const res = await send(`/api/manga/${id}`, 'GET')
  const body = await expectResponse('viewer losing the repair race is served', res, 200)
  ok(
    'race loser returns the stored metadata',
    completed === 200 && body.title === '先着' && body.recordCid === RECORD_CID,
    JSON.stringify(body),
  )
}
{
  const id = 'lnkheal005'
  const rkey = 'rkheal5'
  const boundUri = postUri('rkheal5b')
  addRow(id, { created_at: now() - 600 })
  setThreadPost('rkheal5b', { embed: imageEmbed })
  feeds.set(AUTHOR, [feedPost(rkey, viewer(id), { createdAt: isoAt(now() - 300) })])
  interleave('getAuthorFeed', async () => {
    db.rows.set(id, {
      ...db.rows.get(id),
      state: 'active',
      original_post_uri: boundUri,
    })
  })
  const res = await send(`/api/manga/${id}`, 'GET')
  const body = await expectResponse('viewer sees a concurrent bind to another post', res, 200)
  ok(
    'repair cannot overwrite a concurrent bind',
    db.rows.get(id).original_post_uri === boundUri && body.originalPostUri === boundUri,
    JSON.stringify(body),
  )
}
{
  const id = 'lnkheal006'
  const rkey = 'rkheal6'
  addRow(id, { state: 'active', original_post_uri: postUri(rkey) })
  const same = await post(
    '/api/manga/complete',
    { id, postUrl: postUri(rkey) },
    { auth: makeJwt() },
  )
  await expectResponse('legacy completion of the bound post -> 200', same, 200)
  const other = await post(
    '/api/manga/complete',
    { id, postUrl: postUri('rkheal6b') },
    { auth: makeJwt() },
  )
  await expectResponse('legacy completion of another post -> 409', other, 409, '異なるスレッド')
}
{
  const ip = '198.51.100.99'
  feeds.set(AUTHOR, [])
  for (const id of ['lnkburn001', 'lnkburn002', 'lnkburn003']) {
    addRow(id, { created_at: now() - 600 })
    await send(`/api/manga/${id}`, 'GET', { ip })
  }
  const id = 'lnkburn004'
  const rkey = 'rkburn4'
  addRow(id, { created_at: now() - 600 })
  setThreadPost(rkey, { embed: imageEmbed })
  feeds.set(AUTHOR, [feedPost(rkey, viewer(id), { createdAt: isoAt(now() - 300) })])
  for (let i = 0; i < 3; i += 1) {
    const limited = await send(`/api/manga/${id}`, 'GET', { ip })
    await expectResponse('exhausted IP cannot repair', limited, 404, '完了していません')
  }
  const res = await send(`/api/manga/${id}`, 'GET')
  await expectResponse('exhausted IP leaves the link budget intact', res, 200)
}

console.log('--- error responses ---')
{
  const res = await send('/api/nope', 'GET')
  await expectResponse('unknown route -> JSON 404', res, 404, '見つかりません')
  const wrongMethod = await send('/api/manage/links', 'PUT')
  await expectResponse('wrong method -> JSON 404', wrongMethod, 404, '見つかりません')
}
{
  fetchOverride = (url) =>
    url.pathname.endsWith('resolveHandle')
      ? Response.json(
          { error: 'InvalidRequest', message: 'Unable to resolve handle' },
          { status: 400 },
        )
      : null
  const res = await post(
    '/api/manga/generate',
    { postUrl: 'https://bsky.app/profile/nobody.example.com/post/abc' },
    { auth: makeJwt() },
  )
  fetchOverride = null
  await expectResponse('unknown handle -> Japanese error', res, 400, 'ポストURLの解決')
  const badUrl = await post(
    '/api/manga/generate',
    { postUrl: 'https://bsky.app/' },
    { auth: makeJwt() },
  )
  await expectResponse('own validation message kept', badUrl, 400, 'BlueskyのポストURL')
}
{
  fetchOverride = (url) =>
    url.hostname === 'plc.directory' ? new Response('down', { status: 503 }) : null
  const res = await post(
    '/api/manga/reserve',
    {},
    { auth: makeJwt(plcDid('identitydown')) },
  )
  fetchOverride = null
  await expectResponse('identity outage -> JSON 503', res, 503, '時間をおいて')
}

console.log('--- stored link fields ---')
{
  const res = await post(
    '/api/manga/reserve',
    { title: ` ${'x'.repeat(150)}`, startSide: 'left' },
    { auth: makeJwt() },
  )
  const row = db.rows.get((await res.json()).id)
  ok(
    'reserve stores the capped title, start side and pending state',
    row?.title === 'x'.repeat(100) &&
      row.start_side === 'left' &&
      row.state === 'pending' &&
      row.original_post_uri === 'pending',
    JSON.stringify(row),
  )
  db.rows.delete(row?.id)
}
{
  setThreadPost('rkfields1', { embed: imageEmbed })
  const res = await post(
    '/api/manga/generate',
    { postUrl: postUri('rkfields1'), title: ' 左始まり ', startSide: 'left' },
    { auth: makeJwt() },
  )
  const row = db.rows.get((await res.json()).id)
  ok(
    'generate stores the trimmed title, start side and active state',
    row?.title === '左始まり' &&
      row.start_side === 'left' &&
      row.state === 'active' &&
      row.original_post_uri === postUri('rkfields1'),
    JSON.stringify(row),
  )
  db.rows.delete(row?.id)
}

console.log('--- quota (creation-path purge + atomic guard) ---')
{
  // Purging must also work for authors who never open /manage.
  addRow('lnkqexp001', { created_at: 100 })
  const res = await post(
    '/api/manga/reserve',
    { startSide: 'right' },
    { auth: makeJwt() },
  )
  const body = await expectResponse('reserve succeeds below quota', res, 200)
  ok('expired pending purged by reserve', !db.rows.has('lnkqexp001'))
  db.rows.delete(body.id)
}
{
  const cutoff = now() - 24 * 60 * 60
  const freshRows = () =>
    [...db.rows.values()].filter(
      (row) =>
        row.author_did === AUTHOR &&
        !(row.state === 'pending' && (row.created_at ?? 0) < cutoff),
    ).length
  let filler = 0
  while (freshRows() < 100) {
    filler += 1
    addRow(`lnkqf${String(filler).padStart(5, '0')}`, {
      state: 'active',
      original_post_uri: postUri(`rkqf${filler}`),
      created_at: now(),
    })
  }

  const res = await post(
    '/api/manga/reserve',
    { startSide: 'right' },
    { auth: makeJwt() },
  )
  await expectResponse('reserve at quota -> 429', res, 429, '100件')

  setThreadPost('rkqnew1', {
    embed: {
      $type: 'app.bsky.embed.images#view',
      images: [{ fullsize: 'https://cdn.example.com/imgq.jpg' }],
    },
  })
  const resNew = await post(
    '/api/manga/generate',
    { postUrl: postUri('rkqnew1'), startSide: 'right' },
    { auth: makeJwt() },
  )
  await expectResponse('generate (new thread) at quota -> 429', resNew, 429, '100件')

  const resReuse = await post(
    '/api/manga/generate',
    { postUrl: postUri('rkgen1'), startSide: 'right' },
    { auth: makeJwt() },
  )
  const reuseBody = await expectResponse(
    'generate reuse still works at quota',
    resReuse,
    200,
  )
  ok('reuse flag set at quota', reuseBody.reused === true, JSON.stringify(reuseBody))
}
{
  db.rows.delete('lnkqf00001')
  db.rows.delete('lnkqf00002')
  const originalRandom = crypto.getRandomValues
  let forced = 2
  crypto.getRandomValues = (bytes) =>
    forced-- > 0 ? bytes.fill(7) : originalRandom.call(crypto, bytes)
  try {
    const first = await post('/api/manga/reserve', {}, { auth: makeJwt() })
    const second = await post('/api/manga/reserve', {}, { auth: makeJwt() })
    const firstBody = await first.json()
    const secondBody = await expectResponse('reserve retries an id collision', second, 200)
    ok('collision yields a new id', firstBody.id !== secondBody.id)
  } finally {
    crypto.getRandomValues = originalRandom
  }
}

console.log('--- parallel link creation ---')
// Hold link inserts until every parallel request has reached its own.
const raceInserts = async (requests) => {
  const originalPrepare = db.prepare
  const release = []
  db.prepare = (sql) => {
    const statement = originalPrepare.call(db, sql)
    if (!sql.startsWith('INSERT INTO manga_links')) {
      return statement
    }
    return {
      bind: (...args) => ({
        run: async () => {
          await new Promise((resolve) => {
            release.push(resolve)
            if (release.length >= requests.length) {
              for (const fn of release) {
                fn()
              }
            }
          })
          return statement.bind(...args).run()
        },
      }),
    }
  }
  try {
    return await Promise.all(
      requests.map(async (request) => {
        const res = await request()
        return { status: res.status, body: await res.json() }
      }),
    )
  } finally {
    db.prepare = originalPrepare
  }
}
const ownRows = () =>
  [...db.rows.values()].filter((row) => row.author_did === AUTHOR).length
const reserveLink = () => post('/api/manga/reserve', {}, { auth: makeJwt() })
const generateLink = (rkey) => () =>
  post('/api/manga/generate', { postUrl: postUri(rkey) }, { auth: makeJwt() })
{
  db.rows.delete('lnkqf00003')
  setThreadPost('rkpar1', { embed: imageEmbed })
  setThreadPost('rkpar2', { embed: imageEmbed })
  const before = ownRows()
  const results = await raceInserts([
    reserveLink,
    reserveLink,
    generateLink('rkpar1'),
    generateLink('rkpar2'),
  ])
  const rejected = results.filter(
    ({ status, body }) => status === 429 && body.error.includes('100件'),
  )
  ok(
    'parallel creations with one slot left -> exactly one succeeds',
    results.filter(({ status }) => status === 200).length === 1 &&
      rejected.length === 3,
    JSON.stringify(results),
  )
  ok('parallel creations add one row', ownRows() === before + 1, String(ownRows() - before))
}
{
  // Leave room for every request so only the duplicate check can reject them.
  for (const id of ['lnkqf00004', 'lnkqf00005', 'lnkqf00006']) {
    db.rows.delete(id)
  }
  setThreadPost('rkpar3', { embed: imageEmbed })
  const results = await raceInserts(Array(3).fill(generateLink('rkpar3')))
  const stored = [...db.rows.values()].filter(
    (row) => row.original_post_uri === postUri('rkpar3'),
  )
  ok('parallel generates for one post create one link', stored.length === 1, String(stored.length))
  ok(
    'parallel generate losers reuse the link',
    results.every(({ status, body }) => status === 200 && body.id === stored[0].id) &&
      results.filter(({ body }) => body.reused === true).length === 2,
    JSON.stringify(results),
  )
}

console.log('--- missing DB binding ---')
{
  env.DB = undefined
  try {
    const res = await post('/api/manga/reserve', {}, { auth: makeJwt() })
    await expectResponse('reserve without a DB binding -> JSON 500', res, 500, 'DBバインド')
  } finally {
    env.DB = db
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
