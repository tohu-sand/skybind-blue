import { p256 } from '@noble/curves/nist.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { base58 } from '@scure/base'
import { createHash } from 'node:crypto'

const { verifyServiceJwt, requireServiceAuth } = await import(
  '../.test-bundle/serviceAuth.mjs'
)

const AUD = 'did:web:skybind.blue#skybind_api'
const LXM = 'blue.skybind.manageLink'
const ISS = 'did:plc:abcdefghijklmnopqrstuvwx'

const priv = secp256k1.utils.randomSecretKey()
const pub = secp256k1.getPublicKey(priv)
const toMultikey = (publicKey, prefix = [0xe7, 0x01]) =>
  'z' + base58.encode(new Uint8Array([...prefix, ...publicKey]))

const didDoc = {
  id: ISS,
  verificationMethod: [
    {
      id: `${ISS}#atproto`,
      type: 'Multikey',
      controller: ISS,
      publicKeyMultibase: toMultikey(pub),
    },
  ],
}

let fetchCount = 0
const fetchedUrls = []
let fetchOverride = null
globalThis.fetch = async (url, init) => {
  fetchCount += 1
  fetchedUrls.push(String(url))
  if (fetchOverride) {
    return fetchOverride(url, init)
  }
  if (String(url).includes('plc.directory')) {
    return new Response(JSON.stringify(didDoc), { status: 200 })
  }
  return new Response('nope', { status: 404 })
}

const b64url = (bytes) =>
  Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)))
const now = () => Math.floor(Date.now() / 1000)

const signWith = (privateKey, h, p, curve = secp256k1) => {
  const hash = new Uint8Array(
    createHash('sha256').update(new TextEncoder().encode(`${h}.${p}`)).digest(),
  )
  let sig = curve.sign(hash, privateKey, { prehash: false })
  return sig instanceof Uint8Array ? sig : sig.toBytes('compact')
}

const makeJwt = (headerOverrides = {}, payloadOverrides = {}, opts = {}) => {
  const header = { typ: 'JWT', alg: 'ES256K', ...headerOverrides }
  for (const key of Object.keys(header)) {
    if (header[key] === undefined) delete header[key]
  }
  const payload = {
    iss: ISS,
    aud: AUD,
    lxm: LXM,
    iat: now(),
    exp: now() + 60,
    jti: 'nonce-' + Math.random().toString(36).slice(2),
    ...payloadOverrides,
  }
  const h = enc(header)
  const p = enc(payload)
  const curve = opts.curve ?? secp256k1
  let sig = signWith(opts.priv ?? priv, h, p, curve)
  if (opts.highS) {
    const n = curve.Point.Fn.ORDER
    const r = sig.slice(0, 32)
    let s = BigInt('0x' + Buffer.from(sig.slice(32)).toString('hex'))
    s = n - s
    sig = new Uint8Array([...r, ...Buffer.from(s.toString(16).padStart(64, '0'), 'hex')])
  }
  return `${h}.${p}.${b64url(sig)}`
}

let pass = 0
let fail = 0
// Match the expected error so unrelated failures cannot pass rejection tests.
const check = async (name, fn, shouldPass, errorPattern) => {
  let ok
  let detail = ''
  try {
    await fn()
    ok = shouldPass
    if (!ok) detail = 'resolved but rejection expected'
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (shouldPass) {
      ok = false
      detail = message
    } else if (errorPattern && !errorPattern.test(message)) {
      ok = false
      detail = `rejected with wrong error: ${message}`
    } else {
      ok = true
    }
    if (process.env.VERBOSE) console.log(`   (${name}: ${message})`)
  }
  if (ok) {
    pass += 1
    console.log(`ok   ${name}`)
  } else {
    fail += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const verify = (token) => verifyServiceJwt(token, { lxm: LXM })

console.log('--- JWT claim validation ---')
await check('valid token accepted', () => verify(makeJwt()), true)
await check('missing typ rejected', () => verify(makeJwt({ typ: undefined })), false)
await check('typ=at+jwt rejected', () => verify(makeJwt({ typ: 'at+jwt' })), false)
await check('missing jti rejected', () => verify(makeJwt({}, { jti: undefined })), false)
await check('missing iat rejected', () => verify(makeJwt({}, { iat: undefined })), false)
await check('exp=1e309 (Infinity) rejected', () => verify(makeJwt({}, { exp: 1e309 })), false)
await check('exp 1 year out rejected', () => verify(makeJwt({}, { exp: now() + 31536000 })), false)
await check('future iat rejected', () => verify(makeJwt({}, { iat: now() + 600, exp: now() + 660 })), false, /iatが未来/)
await check('expired token rejected', () => verify(makeJwt({}, { iat: now() - 600, exp: now() - 300 })), false)
await check('exp <= iat rejected', () => verify(makeJwt({}, { iat: now(), exp: now() })), false)
await check('wrong aud rejected', () => verify(makeJwt({}, { aud: 'did:web:evil.example' })), false)
await check('bare-DID aud rejected', () => verify(makeJwt({}, { aud: 'did:web:skybind.blue' })), false)
await check('wrong lxm rejected', () => verify(makeJwt({}, { lxm: 'com.atproto.repo.createRecord' })), false)
await check('kid=#atproto accepted', () => verify(makeJwt({ kid: '#atproto' })), true)
await check('fully-qualified kid rejected', () => verify(makeJwt({ kid: `${ISS}#atproto` })), false)
await check('bad kid rejected', () => verify(makeJwt({ kid: '#evil' })), false)
await check('crit header rejected', () => verify(makeJwt({ crit: ['exp'] })), false, /未対応のJWTヘッダー/)
await check('alg=none rejected', () => verify(makeJwt({ alg: 'none' })), false)
await check('alg=ES256 with k256 key rejected', () => verify(makeJwt({ alg: 'ES256' })), false)
await check('tampered payload rejected', () => {
  const t = makeJwt()
  const [h, , s] = t.split('.')
  return verify(`${h}.${enc({ iss: ISS, aud: AUD, lxm: LXM, iat: now(), exp: now() + 60, jti: 'x' })}.${s}`)
}, false)
await check('high-S signature rejected (malleability)', () => verify(makeJwt({}, {}, { highS: true })), false)

console.log('--- DID document constraints (uncached DIDs) ---')
// Use a separate DID per case so cached documents cannot mask mutations.
const constraintCase = async (name, mutate) => {
  const iss = `did:plc:${name.padEnd(24, 'x').slice(0, 24)}`
  const doc = {
    id: iss,
    verificationMethod: [
      {
        id: `${iss}#atproto`,
        type: 'Multikey',
        controller: iss,
        publicKeyMultibase: toMultikey(pub),
      },
    ],
  }
  mutate(doc.verificationMethod[0])
  fetchOverride = () => new Response(JSON.stringify(doc), { status: 200 })
  try {
    await verify(makeJwt({}, { iss, jti: name + Math.random() }))
  } finally {
    fetchOverride = null
  }
}
await check(
  'missing controller rejected',
  () => constraintCase('noctl', (m) => delete m.controller),
  false,
)
await check(
  'wrong controller rejected',
  () => constraintCase('badctl', (m) => (m.controller = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa')),
  false,
)
await check(
  'non-Multikey type rejected',
  () => constraintCase('badtype', (m) => (m.type = 'EcdsaSecp256k1VerificationKey2019')),
  false,
)

{
  const started = performance.now()
  await check(
    'oversized signing key rejected before decoding',
    () => constraintCase('hugekey', (m) => (m.publicKeyMultibase = 'z'.repeat(60000))),
    false,
    /署名鍵の形式が不正/,
  )
  const elapsed = performance.now() - started
  await check('oversized signing key rejected quickly', async () => {
    if (elapsed > 5000) throw new Error(`${elapsed}ms`)
  }, true)
}

console.log('--- ES256 (P-256) keys ---')
{
  const p256Priv = p256.utils.randomSecretKey()
  const es256Case = (name, opts = {}) => {
    const iss = `did:plc:${name.padEnd(24, 'x')}`
    const doc = {
      id: iss,
      verificationMethod: [
        {
          id: `${iss}#atproto`,
          type: 'Multikey',
          controller: iss,
          publicKeyMultibase: toMultikey(p256.getPublicKey(p256Priv), [0x80, 0x24]),
        },
      ],
    }
    fetchOverride = () => new Response(JSON.stringify(doc), { status: 200 })
    return verify(
      makeJwt({ alg: 'ES256' }, { iss }, { priv: p256Priv, curve: p256, ...opts }),
    ).finally(() => {
      fetchOverride = null
    })
  }
  await check('ES256 token accepted', () => es256Case('pkey'), true)
  await check(
    'ES256 high-S signature rejected',
    () => es256Case('pkeyhighs', { highS: true }),
    false,
    /署名の検証に失敗/,
  )
}

console.log('--- SSRF guards (no network call may escape) ---')
const ssrfCases = [
  'did:web:127.0.0.1',
  'did:web:localhost',
  'did:web:example.com%40169.254.169.254',
  'did:web:192.168.0.1',
  'did:web:skybind.blue%3A8080',
  'did:web:example.com%2Fpath',
  'did:web:example.com%3Fq%3D1',
  'did:web:example.com%23frag',
  'did:web:user%40evil.example',
  'did:web:foo.arpa',
  'did:web:foo.local',
  'did:web:foo.internal',
  'did:web:metadata.google.internal',
  'did:web:foo.onion',
  'did:web:foo.example',
  'did:web:foo.test',
  'did:web:Example.COM',
  'did:web:%41bc.example.com',
  `did:web:${'a'.repeat(64)}.example.com`,
  `did:web:${('a'.repeat(60) + '.').repeat(5)}example.com`,
  'did:web:example.123',
  'did:plc:tooshort',
  'did:plc:ABCDEFGHIJKLMNOPQRSTUVWX',
  'did:evil:whatever',
]
for (const badIss of ssrfCases) {
  const before = fetchCount
  await check(`iss=${badIss.slice(0, 60)} rejected`, () => verify(makeJwt({}, { iss: badIss })), false)
  if (fetchCount !== before) {
    console.log(`   !! NETWORK CALL ESCAPED: ${fetchedUrls[fetchedUrls.length - 1]}`)
    fail += 1
  }
}

console.log('--- response body limits (attacker-owned did:web) ---')
const WEB_ISS = 'did:web:evil-pds.example.com'
{
  let enqueued = 0
  fetchOverride = () => {
    const stream = new ReadableStream({
      pull(controller) {
        // Supply chunks on demand without ending the stream.
        enqueued += 16384
        controller.enqueue(new Uint8Array(16384))
      },
    })
    return new Response(stream, { status: 200 })
  }
  await check(
    'oversized body without content-length rejected with size error',
    () => verify(makeJwt({}, { iss: WEB_ISS, jti: 'big-' + Math.random() })),
    false,
    /大きすぎ/,
  )
  fetchOverride = null
  // Allow one chunk to cross the cap and one for stream readahead.
  console.log(`   bytes served before cutoff: ${enqueued}`)
  if (enqueued > 64 * 1024 + 2 * 16384) {
    fail += 1
    console.log(`FAIL body read exceeded cap before rejecting (${enqueued} bytes)`)
  } else {
    pass += 1
    console.log('ok   body read stopped within two chunks of the 64KiB cap')
  }
}
{
  let cancelled = false
  fetchOverride = () => {
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024))
      },
      cancel() {
        cancelled = true
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-length': String(70 * 1024) },
    })
  }
  await check(
    'declared 70KB content-length rejected with size error',
    () => verify(makeJwt({}, { iss: WEB_ISS, jti: 'cl-' + Math.random() })),
    false,
    /大きすぎ/,
  )
  fetchOverride = null
  if (cancelled) {
    pass += 1
    console.log('ok   unread body cancelled on early reject')
  } else {
    fail += 1
    console.log('FAIL unread body was not cancelled on early reject')
  }
}
await check('slow body aborted by timeout (~5s)', async () => {
  fetchOverride = (url, init) => {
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
  try {
    await requireServiceAuth(
      `Bearer ${makeJwt({}, { iss: WEB_ISS, jti: 'slow-' + Math.random() })}`,
      LXM,
      null,
    )
  } finally {
    fetchOverride = null
  }
}, false, /時間をおいて/)

console.log('--- replay prevention ---')
const seen = new Set()
const db = {
  prepare(sql) {
    return {
      bind(...args) {
        return {
          async run() {
            if (sql.startsWith('INSERT OR IGNORE')) {
              if (seen.has(args[0])) return { meta: { changes: 0 } }
              seen.add(args[0])
              return { meta: { changes: 1 } }
            }
            return { meta: { changes: 0 } }
          },
        }
      },
    }
  },
}
const token = makeJwt()
await check('first use accepted', async () => {
  const did = await requireServiceAuth(`Bearer ${token}`, LXM, db)
  if (did !== ISS) throw new Error('wrong did')
}, true)
await check('replay of same token rejected', () => requireServiceAuth(`Bearer ${token}`, LXM, db), false, /再利用/)
await check('same jti from another issuer accepted', async () => {
  const iss = 'did:plc:jtiscopexxxxxxxxxxxxxxxx'
  const doc = {
    id: iss,
    verificationMethod: [
      { ...didDoc.verificationMethod[0], id: `${iss}#atproto`, controller: iss },
    ],
  }
  await requireServiceAuth(`Bearer ${makeJwt({}, { jti: 'shared' })}`, LXM, db)
  fetchOverride = () => new Response(JSON.stringify(doc), { status: 200 })
  try {
    await requireServiceAuth(`Bearer ${makeJwt({}, { iss, jti: 'shared' })}`, LXM, db)
  } finally {
    fetchOverride = null
  }
}, true)
await check('missing Authorization rejected', () => requireServiceAuth(undefined, LXM, db), false)

console.log('--- DID resolution failure status ---')
const failingStream = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('reset'))
      },
    }),
    { status: 200 },
  )
const statusCases = [
  ['network error', () => Promise.reject(new TypeError('network down')), 503],
  ['body stream error', failingStream, 503],
  ['upstream 503', () => new Response('x', { status: 503 }), 503],
  ['upstream 429', () => new Response('x', { status: 429 }), 503],
  ['upstream 404', () => new Response('x', { status: 404 }), 401],
  ['redirect', () => new Response(null, { status: 302 }), 401],
  ['malformed document', () => new Response('x', { status: 200 }), 401],
  ['oversized document', () => new Response('x'.repeat(70 * 1024), { status: 200 }), 401],
]
for (const [name, respond, status] of statusCases) {
  await check(`${name} -> ${status}, jti unused`, async () => {
    const jtiCount = seen.size
    const iss = 'did:plc:unavailablexxxxxxxxxxxxx'
    fetchOverride = respond
    let err = null
    try {
      await requireServiceAuth(`Bearer ${makeJwt({}, { iss })}`, LXM, db)
    } catch (caught) {
      err = caught
    } finally {
      fetchOverride = null
    }
    if (err?.status !== status) throw new Error(`status ${err?.status}`)
    if (seen.size !== jtiCount) throw new Error('jti consumed')
  }, true)
}

console.log('--- key rotation (dedicated DID: earlier bad-signature cases')
console.log('    already consumed the shared DID\'s refetch-cooldown slot) ---')
const ROT_ISS = 'did:plc:ccdefghijklmnopqrstuvwxy'.slice(0, 32)
const priv2 = secp256k1.utils.randomSecretKey()
const rotDoc = {
  id: ROT_ISS,
  verificationMethod: [
    {
      id: `${ROT_ISS}#atproto`,
      type: 'Multikey',
      controller: ROT_ISS,
      publicKeyMultibase: toMultikey(pub),
    },
  ],
}
fetchOverride = () => new Response(JSON.stringify(rotDoc), { status: 200 })
const rotJwt = (privateKey, jti) => {
  const h = enc({ typ: 'JWT', alg: 'ES256K' })
  const p = enc({ iss: ROT_ISS, aud: AUD, lxm: LXM, iat: now(), exp: now() + 60, jti })
  return `${h}.${p}.${b64url(signWith(privateKey, h, p))}`
}
await check('pre-rotation token accepted (caches old key)', () => verify(rotJwt(priv, 'rot-a')), true)
rotDoc.verificationMethod[0].publicKeyMultibase = toMultikey(secp256k1.getPublicKey(priv2))
await check('OLD-key token still valid while cache is fresh', () => verify(rotJwt(priv, 'rot-b')), true)
await check('NEW-key token accepted via cache bypass', () => verify(rotJwt(priv2, 'rot-c')), true)
// The forced refetch cached the new key and started this DID's cooldown.
{
  const before = fetchCount
  await check(
    'OLD-key token during cooldown rejected without network',
    () => verify(rotJwt(priv, 'rot-d')),
    false,
    /署名の検証に失敗/,
  )
  if (fetchCount === before) {
    pass += 1
    console.log('ok   no refetch during cooldown')
  } else {
    fail += 1
    console.log('FAIL cooldown did not prevent refetch')
  }
}
fetchOverride = null

console.log('--- forced refetch outcome during the cooldown ---')
{
  const realNow = Date.now
  let clockOffset = 0
  Date.now = () => realNow() + clockOffset
  const outage = () => Promise.reject(new TypeError('network down'))
  const notFound = () => new Response('x', { status: 404 })
  // Cache a document holding the old key, then publish the new one.
  const rotate = async (iss) => {
    const docWith = (publicKey) => () =>
      Response.json({
        id: iss,
        verificationMethod: [
          {
            id: `${iss}#atproto`,
            type: 'Multikey',
            controller: iss,
            publicKeyMultibase: toMultikey(publicKey),
          },
        ],
      })
    fetchOverride = docWith(pub)
    await requireServiceAuth(`Bearer ${makeJwt({}, { iss })}`, LXM, db)
    return docWith(secp256k1.getPublicKey(priv2))
  }
  const attempt = (name, iss, privateKey, respond, status, fetches) =>
    check(`${name} -> ${status}, fetches: ${fetches}`, async () => {
      fetchOverride = respond
      const before = fetchCount
      let actual = 200
      try {
        await requireServiceAuth(
          `Bearer ${makeJwt({}, { iss }, { priv: privateKey })}`,
          LXM,
          db,
        )
      } catch (err) {
        actual = err?.status
      }
      const used = fetchCount - before
      if (actual !== status || used !== fetches) {
        throw new Error(`status ${actual}, fetches ${used}`)
      }
    }, true)
  const badPriv = secp256k1.utils.randomSecretKey()
  try {
    const iss = 'did:plc:outagerotationxxxxxxxxxx'
    const healthy = await rotate(iss)
    await attempt('rotated key during an outage', iss, priv2, outage, 503, 1)
    await attempt('retry inside the cooldown', iss, priv2, healthy, 503, 0)
    await attempt('cached key inside the cooldown', iss, priv, outage, 200, 0)
    clockOffset += 61 * 1000
    await attempt('retry after the cooldown', iss, priv2, healthy, 200, 1)
    await attempt('bad signature after recovery', iss, badPriv, healthy, 401, 0)

    const goneIss = 'did:plc:outagethengonexxxxxxxxxx'
    await rotate(goneIss)
    await attempt('outage before a permanent failure', goneIss, priv2, outage, 503, 1)
    clockOffset += 61 * 1000
    await attempt('permanent refetch failure', goneIss, priv2, notFound, 401, 1)
    await attempt('retry after a permanent failure', goneIss, priv2, notFound, 401, 0)

    const badIss = 'did:plc:badsignaturexxxxxxxxxxxx'
    const badHealthy = await rotate(badIss)
    await attempt('bad signature, healthy directory', badIss, badPriv, badHealthy, 401, 1)
    await attempt('bad signature retried in the cooldown', badIss, badPriv, badHealthy, 401, 0)
  } finally {
    Date.now = realNow
    fetchOverride = null
  }
}

// A separate DID ensures the wrong-key test starts without a cached document.
const ISS2 = 'did:plc:bbcdefghijklmnopqrstuvwx'
const doc2 = {
  ...didDoc,
  id: ISS2,
  verificationMethod: [
    { ...didDoc.verificationMethod[0], id: `${ISS2}#atproto`, controller: ISS2 },
  ],
}
fetchOverride = (url) =>
  new Response(JSON.stringify(String(url).includes(ISS2) ? doc2 : didDoc), { status: 200 })
const beforeUncached = fetchCount
await check('uncached DID: wrong-key signature rejected', () => {
  const h = enc({ typ: 'JWT', alg: 'ES256K' })
  const p = enc({ iss: ISS2, aud: AUD, lxm: LXM, iat: now(), exp: now() + 60, jti: 'stale-1' })
  // doc2 publishes pub, but this token is signed with priv2.
  return verify(`${h}.${p}.${b64url(signWith(priv2, h, p))}`)
}, false, /署名の検証に失敗/)
fetchOverride = null
const used = fetchCount - beforeUncached
console.log(`   fetches for uncached bad signature: ${used}`)
if (used > 1) {
  console.log('   !! outbound amplification: more than one fetch')
  fail += 1
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
