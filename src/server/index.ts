import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { HTTPException } from 'hono/http-exception'
import {
  COMIC_COLLECTION,
  MAX_TITLE_LENGTH,
  SERVICE_AUTH_LXM,
  parseComicRecordUri,
  parsePostUri,
  type StartSide,
} from '../shared/comicRecord'
import {
  LINK_ID_PATTERN,
  readCompletePayload,
  readGeneratePayload,
  readReservePayload,
} from './auth'
import { purgeExpiredJti, requireServiceAuth } from './serviceAuth'
import {
  createAgent,
  fetchMangaThread,
  fetchPostSummary,
  fetchRepoRecord,
  findPublishedLinkPost,
  generateShortId,
  resolvePdsEndpoint,
  resolvePostUri,
  type FetchedRecord,
} from './manga'

type Bindings = {
  DB: D1Database
  APP_URL: string
  BSKY_PUBLIC_API: string
}

type MangaRow = {
  id: string
  author_did: string
  title: string | null
  start_side: string | null
  original_post_uri: string
  record_cid: string | null
  // Selected for pending-link recovery.
  created_at?: number | null
}

const MAX_LINKS_PER_AUTHOR = 100
// Cache viewer responses to reduce sequential upstream thread requests.
const VIEWER_CACHE_SECONDS = 60
// Keep this short because a new post may not be indexed yet.
const POST_GONE_CACHE_SECONDS = 10
// Abandoned reservations stop counting toward the author's quota after this period.
const PENDING_TTL_SECONDS = 24 * 60 * 60
// Enforce the quota within INSERT so concurrent requests cannot exceed it.
const QUOTA_GUARD_SQL = `(SELECT COUNT(1) FROM manga_links WHERE author_did = ? AND NOT (state = 'pending' AND created_at < (CAST(strftime('%s','now') AS INTEGER) - ${PENDING_TTL_SECONDS}))) < ${MAX_LINKS_PER_AUTHOR}`
const QUOTA_ERROR_MESSAGE = `リンク生成は1アカウントあたり${MAX_LINKS_PER_AUTHOR}件までです。`
// Retain pending rows beyond quota expiry so already-published URLs remain repairable.
const PENDING_PURGE_TTL_SECONDS = 180 * 24 * 60 * 60
const purgeExpiredPending = (db: D1Database, authorDid: string) =>
  db
    .prepare(
      `DELETE FROM manga_links WHERE author_did = ? AND state = 'pending' AND created_at < (CAST(strftime('%s','now') AS INTEGER) - ${PENDING_PURGE_TTL_SECONDS})`,
    )
    .bind(authorDid)
    .run()

// Upstream and runtime errors are in English; show only our own Japanese messages.
const toErrorMessage = (err: unknown, fallback: string) =>
  err instanceof Error && /[ぁ-んァ-ヶ]/.test(err.message) ? err.message : fallback

const isNotFoundError = (err: unknown) => {
  if (!err || typeof err !== 'object') {
    return false
  }
  const maybe = err as { error?: string; status?: number }
  // getRecord may report missing records as HTTP 400 with RecordNotFound.
  if (maybe.error === 'NotFound' || maybe.error === 'RecordNotFound') {
    return true
  }
  if (typeof maybe.status === 'number' && maybe.status === 404) {
    return true
  }
  return (
    err instanceof Error &&
    (/not found/i.test(err.message) || /could not locate record/i.test(err.message))
  )
}

const viewerUrlFor = (env: Bindings, id: string) =>
  new URL(`/v/${id}`, env.APP_URL || 'https://skybind.blue').toString()

const publicAgent = (env: Bindings) =>
  createAgent(env.BSKY_PUBLIC_API || 'https://public.api.bsky.app')

const authenticate = async (c: Context<{ Bindings: Bindings }>) => {
  if (!c.env.DB) {
    throw new HTTPException(500, { message: 'DBバインドが未設定です。' })
  }
  const authorDid = await requireServiceAuth(
    c.req.header('Authorization'),
    SERVICE_AUTH_LXM,
    c.env.DB,
  )
  // Schedule nonce cleanup even if the request fails after authentication.
  c.executionCtx.waitUntil(
    purgeExpiredJti(c.env.DB).catch((err) => console.error(err)),
  )
  return authorDid
}

export const app = new Hono<{ Bindings: Bindings }>()

app.use(
  '*',
  cors({
    origin: (origin, c) => {
      // Viewer data is public and needs no credentials.
      if (c.req.method === 'GET' && c.req.path.startsWith('/api/manga/')) {
        return '*'
      }
      const allowed = (c.env as Bindings | undefined)?.APP_URL ?? 'https://skybind.blue'
      return origin === allowed ? origin : null
    },
  }),
)

app.get('/api/health', (c) => c.json({ ok: true }))

// Returns null when the author is at the quota.
const reserveLink = async (
  db: D1Database,
  authorDid: string,
  link: { title?: string; startSide: StartSide },
): Promise<string | null> => {
  for (let attempt = 1; ; attempt += 1) {
    const id = generateShortId()
    try {
      const result = await db
        .prepare(
          `INSERT INTO manga_links (id, author_did, title, pages_json, start_side, original_post_uri, state)
           SELECT ?, ?, ?, ?, ?, ?, ?
           WHERE ${QUOTA_GUARD_SQL}`,
        )
        .bind(
          id,
          authorDid,
          link.title ?? null,
          '[]',
          link.startSide,
          'pending',
          'pending',
          authorDid,
        )
        .run()
      // ID collisions throw; zero changes means the quota guard rejected the insert.
      return result.meta.changes ? id : null
    } catch (err) {
      if (attempt === 5) {
        throw err
      }
    }
  }
}

app.post('/api/manga/reserve', async (c) => {
  const authorDid = await authenticate(c)
  const payload = await readReservePayload(c)

  let id: string | null
  try {
    await purgeExpiredPending(c.env.DB, authorDid)
    id = await reserveLink(c.env.DB, authorDid, payload)
  } catch (err) {
    console.error(err)
    return c.json({ error: 'DBへの書き込みに失敗しました。' }, 500)
  }
  if (!id) {
    return c.json({ error: QUOTA_ERROR_MESSAGE }, 429)
  }

  return c.json({ id, viewerUrl: viewerUrlFor(c.env, id) })
})

app.post('/api/manga/generate', async (c) => {
  const authorDid = await authenticate(c)
  const payload = await readGeneratePayload(c)
  const agent = publicAgent(c.env)
  let postUri = ''
  try {
    postUri = await resolvePostUri(agent, payload.postUrl)
  } catch (err) {
    console.error(err)
    return c.json(
      { error: toErrorMessage(err, 'ポストURLの解決に失敗しました。') },
      400,
    )
  }

  let thread: Awaited<ReturnType<typeof fetchMangaThread>>
  try {
    thread = await fetchMangaThread(agent, postUri)
  } catch (err) {
    console.error(err)
    if (isNotFoundError(err)) {
      return c.json(
        { error: '投稿が削除されたか非公開のため、レコードを作成できません。' },
        404,
      )
    }
    return c.json({ error: 'スレッド取得に失敗しました。' }, 502)
  }
  // Store only a DID-form URI in the caller's repo. A handle-form URI would be
  // re-resolved on every view and follow the handle to whoever holds it later.
  if (
    thread.authorDid !== authorDid ||
    parsePostUri(thread.originalPostUri)?.did !== authorDid
  ) {
    return c.json({ error: '作者本人のみURLを生成できます。' }, 403)
  }

  if (!thread.pages.length) {
    return c.json({ error: '画像付きのポストが見つかりませんでした。' }, 400)
  }

  const findActiveLink = () =>
    c.env.DB.prepare(
      "SELECT id, title FROM manga_links WHERE author_did = ? AND original_post_uri = ? AND state = 'active' ORDER BY created_at DESC LIMIT 1",
    )
      .bind(authorDid, thread.originalPostUri)
      .first<{ id: string; title: string | null }>()
  const respond = (id: string, reusedLink?: { title: string | null }) =>
    c.json({
      id,
      viewerUrl: viewerUrlFor(c.env, id),
      rootUri: thread.originalPostUri,
      rootCid: thread.rootCid,
      posts: thread.posts,
      pageCount: thread.pages.length,
      sensitiveSelfLabels: thread.sensitiveSelfLabels,
      reused: reusedLink ? true : undefined,
      title: reusedLink?.title || undefined,
    })

  // Reuse existing links before checking the quota so authors at the limit can retrieve them.
  try {
    const existing = await findActiveLink()
    if (existing) {
      return respond(existing.id, existing)
    }
    // Activate a reservation only for its original post; later posts may quote its URL.
    const reserved = await c.env.DB.prepare(
      "SELECT id, created_at FROM manga_links WHERE author_did = ? AND original_post_uri = 'pending' AND instr(?, '/v/' || id) > 0 ORDER BY created_at DESC LIMIT 1",
    )
      .bind(authorDid, thread.rootText)
      .first<{ id: string; created_at: number | null }>()
    const publishedUri =
      reserved &&
      (await findPublishedLinkPost(
        agent,
        authorDid,
        reserved.id,
        reserved.created_at,
      ).catch((err) => {
        console.error('pending link scan failed', err)
        return null
      }))
    if (reserved && publishedUri === thread.originalPostUri) {
      await c.env.DB.prepare(
        `UPDATE manga_links SET original_post_uri = ?, state = 'active'
         WHERE id = ? AND original_post_uri = 'pending'
           AND NOT EXISTS (SELECT 1 FROM manga_links WHERE author_did = ? AND original_post_uri = ? AND state = 'active')`,
      )
        .bind(thread.originalPostUri, reserved.id, authorDid, thread.originalPostUri)
        .run()
      const activated = await findActiveLink()
      if (activated) {
        return respond(activated.id, activated)
      }
    }
  } catch (err) {
    console.error(err)
    return c.json({ error: '既存リンクの確認に失敗しました。' }, 500)
  }

  // A comic record points to one viewer URL. Check duplicates and quota atomically;
  // a concurrent request that loses the insert reuses the existing link.
  const id = generateShortId()
  try {
    await purgeExpiredPending(c.env.DB, authorDid)
    const result = await c.env.DB.prepare(
      `INSERT INTO manga_links (id, author_did, title, pages_json, start_side, original_post_uri, state)
       SELECT ?, ?, ?, ?, ?, ?, 'active'
       WHERE NOT EXISTS (SELECT 1 FROM manga_links WHERE author_did = ? AND original_post_uri = ? AND state = 'active')
         AND ${QUOTA_GUARD_SQL}`,
    )
      .bind(
        id,
        authorDid,
        payload.title ?? null,
        '[]',
        payload.startSide,
        thread.originalPostUri,
        authorDid,
        thread.originalPostUri,
        authorDid,
      )
      .run()
    if (!result.meta.changes) {
      const existing = await findActiveLink()
      if (existing) {
        return respond(existing.id, existing)
      }
      // No concurrent link exists, so the quota guard rejected the insert.
      return c.json({ error: QUOTA_ERROR_MESSAGE }, 429)
    }
  } catch (err) {
    console.error(err)
    return c.json({ error: 'DBへの書き込みに失敗しました。' }, 500)
  }

  return respond(id)
})

// Record completion needs no service auth, so bound its upstream fetches.
// These limits apply per isolate; global limits require platform WAF rules.
const RATE_WINDOW_MS = 60 * 1000
const RATE_MAX_ATTEMPTS = 30
// Above the IP limit, so one client cannot block another author's link.
const LINK_RATE_MAX_ATTEMPTS = 150
const RATE_BUCKET_MAX = 10_000
const rateBuckets = new Map<string, { count: number; resetAt: number }>()

const isRateLimited = (key: string, maxAttempts = RATE_MAX_ATTEMPTS): boolean => {
  const now = Date.now()
  const bucket = rateBuckets.get(key)
  if (bucket && bucket.resetAt > now) {
    bucket.count += 1
    return bucket.count > maxAttempts
  }
  if (rateBuckets.size >= RATE_BUCKET_MAX) {
    for (const [k, v] of rateBuckets) {
      if (v.resetAt <= now) {
        rateBuckets.delete(k)
      }
    }
    if (rateBuckets.size >= RATE_BUCKET_MAX) {
      const oldest = rateBuckets.keys().next().value
      if (oldest) {
        rateBuckets.delete(oldest)
      }
    }
  }
  rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS })
  return false
}

// One IPv6 host usually controls a whole /64, so key those clients by prefix.
const toRateLimitIp = (ip: string) => {
  // IPv4-mapped addresses contain dots and must not share one prefix.
  if (!ip.includes(':') || ip.includes('.')) {
    return ip
  }
  const [head, tail] = ip
    .toLowerCase()
    .split('::')
    .map((part) => part.split(':').filter(Boolean))
  const gap = tail ? Math.max(0, 8 - head.length - tail.length) : 0
  return [...head, ...Array<string>(gap).fill('0'), ...(tail ?? [])]
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')
}

// atproto uses CIDv1 in lowercase base32 ("b..." multibase prefix).
const isLikelyCid = (value: unknown): value is string =>
  typeof value === 'string' && /^b[a-z2-7]{10,}$/.test(value)

// PDSes may store unknown-lexicon records without validation; check all fields used here.
const validateComicRecord = (
  record: FetchedRecord,
  expected: {
    recordUri: string
    recordCid: string
    did: string
    rkey: string
    viewerUrl: string
  },
): { error: string; status: 400 | 409 } | { subjectUri: string; subjectCid: string } => {
  if (record.uri !== expected.recordUri) {
    return { error: '取得したレコードのURIが一致しません。', status: 400 }
  }
  if (expected.recordCid !== record.cid) {
    return { error: 'レコードが書き込み後に変更されています。', status: 409 }
  }
  const value = record.value
  if (value.$type !== COMIC_COLLECTION) {
    return { error: 'レコードの$typeが不正です。', status: 400 }
  }
  const subject = value.subject as { uri?: unknown; cid?: unknown } | undefined
  const subjectUri = typeof subject?.uri === 'string' ? subject.uri : ''
  const subjectPost = parsePostUri(subjectUri)
  if (!subjectPost || !isLikelyCid(subject?.cid)) {
    return { error: 'レコードのsubjectが不正です。', status: 400 }
  }
  const subjectCid = subject.cid as string
  if (subjectPost.did !== expected.did) {
    return { error: 'subjectの作者がレコード所有者と一致しません。', status: 400 }
  }
  if (subjectPost.rkey !== expected.rkey) {
    return { error: 'レコードキーがsubjectのrkeyと一致しません。', status: 400 }
  }
  if (value.url !== expected.viewerUrl) {
    return { error: 'レコードのurlがこのリンクと一致しません。', status: 400 }
  }
  if (value.posts !== undefined) {
    const posts = value.posts
    if (!Array.isArray(posts) || posts.length === 0 || posts.length > 1000) {
      return { error: 'レコードのpostsが不正です。', status: 400 }
    }
    const seen = new Set<string>()
    for (const item of posts) {
      const uri = (item as { uri?: unknown } | null)?.uri
      const cid = (item as { cid?: unknown } | null)?.cid
      if (typeof uri !== 'string' || !isLikelyCid(cid)) {
        return { error: 'レコードのpostsが不正です。', status: 400 }
      }
      const parsedPost = parsePostUri(uri)
      if (!parsedPost || parsedPost.did !== expected.did || seen.has(uri)) {
        return { error: 'レコードのpostsが不正です。', status: 400 }
      }
      seen.add(uri)
    }
    const first = posts[0] as { uri: string; cid: string }
    if (first.uri !== subjectUri || first.cid !== subjectCid) {
      return { error: 'レコードのpostsがsubjectと一致しません。', status: 400 }
    }
  }
  if (
    (value.title !== undefined &&
      (typeof value.title !== 'string' || value.title.length > 1000)) ||
    (value.startSide !== undefined &&
      (typeof value.startSide !== 'string' || value.startSide.length > 32)) ||
    (value.language !== undefined &&
      (typeof value.language !== 'string' || value.language.length > 48)) ||
    (value.pageCount !== undefined &&
      (!Number.isInteger(value.pageCount) || (value.pageCount as number) < 1)) ||
    typeof value.createdAt !== 'string' ||
    Number.isNaN(Date.parse(value.createdAt))
  ) {
    return { error: 'レコードのフィールドが不正です。', status: 400 }
  }
  if (value.labels !== undefined) {
    const labels = value.labels as
      | { $type?: unknown; values?: unknown }
      | null
    const values = Array.isArray(labels?.values) ? labels.values : null
    if (
      !labels ||
      labels.$type !== 'com.atproto.label.defs#selfLabels' ||
      !values ||
      values.length > 10 ||
      values.some((entry) => {
        const val = (entry as { val?: unknown } | null)?.val
        return typeof val !== 'string' || !val || val.length > 128
      })
    ) {
      return { error: 'レコードのlabelsが不正です。', status: 400 }
    }
  }
  return { subjectUri, subjectCid }
}

app.post('/api/manga/complete', async (c) => {
  // Count malformed and oversized bodies toward the IP limit before parsing.
  const clientIp = toRateLimitIp(c.req.header('CF-Connecting-IP') ?? 'unknown')
  if (isRateLimited(`ip:${clientIp}`)) {
    return c.json(
      { error: '試行回数が多すぎます。しばらく待ってから再試行してください。' },
      429,
    )
  }

  const payload = await readCompletePayload(c)

  if (
    payload.kind === 'record' &&
    isRateLimited(`link:${payload.id}`, LINK_RATE_MAX_ATTEMPTS)
  ) {
    return c.json(
      { error: '試行回数が多すぎます。しばらく待ってから再試行してください。' },
      429,
    )
  }

  if (!c.env.DB) {
    return c.json({ error: 'DBバインドが未設定です。' }, 500)
  }

  const row = (await c.env.DB.prepare(
    'SELECT id, author_did, title, start_side, original_post_uri, record_cid FROM manga_links WHERE id = ?',
  )
    .bind(payload.id)
    .first()) as MangaRow | null

  if (!row) {
    return c.json({ error: 'リンクが見つかりませんでした。' }, 404)
  }

  const viewerUrl = viewerUrlFor(c.env, payload.id)
  const wasPending = row.original_post_uri === 'pending'

  if (payload.kind === 'record') {
    // The author's PDS record proves ownership and binds this link through its url.
    const parsed = parseComicRecordUri(payload.recordUri)
    if (!parsed) {
      return c.json({ error: 'recordUriの形式が正しくありません。' }, 400)
    }
    if (parsed.did !== row.author_did) {
      return c.json({ error: '予約した作者本人のレコードのみ紐づけできます。' }, 403)
    }

    let record: FetchedRecord
    try {
      const pds = await resolvePdsEndpoint(parsed.did)
      record = await fetchRepoRecord(pds, parsed.did, COMIC_COLLECTION, parsed.rkey)
    } catch (err) {
      console.error(err)
      return c.json(
        { error: toErrorMessage(err, 'レコードの取得に失敗しました。') },
        502,
      )
    }

    const verdict = validateComicRecord(record, {
      recordUri: payload.recordUri,
      recordCid: payload.recordCid,
      did: parsed.did,
      rkey: parsed.rkey,
      viewerUrl,
    })
    if ('error' in verdict) {
      return c.json({ error: verdict.error }, verdict.status)
    }
    const subjectUri = verdict.subjectUri
    if (!wasPending && row.original_post_uri !== subjectUri) {
      return c.json({ error: '既存リンクと異なるスレッドは紐づけできません。' }, 409)
    }

    // Verify the subject against the live post, including its CID and author.
    const agent = publicAgent(c.env)
    try {
      const subjectPost = await fetchPostSummary(agent, subjectUri)
      if (subjectPost.authorDid !== parsed.did) {
        return c.json({ error: 'subjectのポスト作者が一致しません。' }, 400)
      }
      if (!subjectPost.cid) {
        return c.json({ error: '検証に必要なポスト情報が取得できませんでした。' }, 502)
      }
      if (subjectPost.cid !== verdict.subjectCid) {
        return c.json({ error: 'subjectのCIDが実際のポストと一致しません。' }, 400)
      }
    } catch (err) {
      console.error(err)
      return c.json({ error: 'subjectのポストが取得できませんでした。' }, 502)
    }

    const recordTitle =
      typeof record.value.title === 'string'
        ? record.value.title.slice(0, MAX_TITLE_LENGTH)
        : null
    const recordStartSide = record.value.startSide === 'left' ? 'left' : 'right'

    // Accept a concurrent bind to the same post, but reject rebinds and stale writes.
    try {
      const updated = await c.env.DB.prepare(
        "UPDATE manga_links SET original_post_uri = ?, record_cid = ?, state = 'active', title = ?, start_side = ? WHERE id = ? AND original_post_uri IN ('pending', ?) AND record_cid IS ?",
      )
        .bind(
          subjectUri,
          record.cid,
          recordTitle,
          recordStartSide,
          payload.id,
          subjectUri,
          row.record_cid,
        )
        .run()
      if (!updated.meta.changes) {
        return c.json(
          { error: '別の更新と競合しました。もう一度お試しください。' },
          409,
        )
      }
    } catch (updateErr) {
      console.error(updateErr)
      return c.json({ error: 'DBの更新に失敗しました。' }, 500)
    }

    return c.json({
      id: payload.id,
      viewerUrl,
      pending: wasPending || undefined,
      recordCid: record.cid,
    })
  }

  // Failed record writes fall back to service auth.
  const authorDid = await authenticate(c)
  if (row.author_did !== authorDid) {
    return c.json({ error: '作者本人のみURLを更新できます。' }, 403)
  }

  const agent = publicAgent(c.env)
  let postUri = ''
  try {
    postUri = await resolvePostUri(agent, payload.postUrl)
  } catch (err) {
    console.error(err)
    return c.json(
      { error: toErrorMessage(err, 'ポストURLの解決に失敗しました。') },
      400,
    )
  }

  const postAuthorDid = parsePostUri(postUri)?.did
  if (!postAuthorDid) {
    return c.json({ error: 'BlueskyのポストURLを入力してください。' }, 400)
  }
  if (postAuthorDid !== row.author_did) {
    return c.json({ error: '予約した作者本人のポストのみ紐づけできます。' }, 403)
  }

  if (wasPending) {
    // The root post must contain this viewer URL to bind it to the reservation.
    let postText = ''
    try {
      postText = (await fetchPostSummary(agent, postUri)).text
    } catch (err) {
      console.error(err)
      return c.json({ error: 'ポストの取得に失敗しました。' }, 502)
    }
    if (!postText.includes(`/v/${payload.id}`)) {
      return c.json(
        { error: 'ポスト本文にこのリンクのURLが含まれていないため、紐づけできません。' },
        403,
      )
    }

    // Accept a concurrent bind to the same post, but reject rebinds.
    try {
      const updated = await c.env.DB.prepare(
        "UPDATE manga_links SET original_post_uri = ?, state = 'active' WHERE id = ? AND original_post_uri IN ('pending', ?)",
      )
        .bind(postUri, payload.id, postUri)
        .run()
      if (!updated.meta.changes) {
        return c.json(
          { error: '別の更新と競合しました。もう一度お試しください。' },
          409,
        )
      }
    } catch (updateErr) {
      console.error(updateErr)
      return c.json({ error: 'DBの更新に失敗しました。' }, 500)
    }

    return c.json({ id: payload.id, viewerUrl, pending: true })
  }

  if (postUri !== row.original_post_uri) {
    return c.json({ error: '既存リンクと異なるスレッドは紐づけできません。' }, 409)
  }

  return c.json({ id: payload.id, viewerUrl })
})

// Uploads publish the viewer URL before completion. Recover pending links from
// the author's root post, with per-link and per-IP limits on unauthenticated scans.
const REPAIR_MAX_ATTEMPTS = 3

const tryRepairPendingLink = async (
  c: { env: Bindings; req: { header: (name: string) => string | undefined } },
  row: MangaRow,
): Promise<MangaRow | null> => {
  const clientIp = toRateLimitIp(c.req.header('CF-Connecting-IP') ?? 'unknown')
  // Check the IP first to preserve the link's scan budget.
  if (
    isRateLimited(`repairip:${clientIp}`, REPAIR_MAX_ATTEMPTS) ||
    isRateLimited(`repair:${row.id}`, REPAIR_MAX_ATTEMPTS)
  ) {
    return null
  }

  const agent = publicAgent(c.env)
  let foundUri: string | null = null
  try {
    foundUri = await findPublishedLinkPost(
      agent,
      row.author_did,
      row.id,
      typeof row.created_at === 'number' ? row.created_at : null,
    )
  } catch (err) {
    console.error('pending repair scan failed', err)
    return null
  }
  if (!foundUri || parsePostUri(foundUri)?.did !== row.author_did) {
    return null
  }

  try {
    // A concurrent completion must not rebind an already-active link.
    const updated = await c.env.DB.prepare(
      "UPDATE manga_links SET original_post_uri = ?, state = 'active' WHERE id = ? AND original_post_uri = 'pending'",
    )
      .bind(foundUri, row.id)
      .run()
    if (!updated.meta.changes) {
      // Another request may have activated the link first; serve its result.
      const current = (await c.env.DB.prepare(
        'SELECT id, author_did, title, start_side, original_post_uri, record_cid FROM manga_links WHERE id = ?',
      )
        .bind(row.id)
        .first()) as MangaRow | null
      return current && current.original_post_uri !== 'pending' ? current : null
    }
  } catch (err) {
    console.error('pending repair update failed', err)
    return null
  }
  return { ...row, original_post_uri: foundUri }
}

app.get('/api/manga/:id', async (c) => {
  const id = c.req.param('id')
  // Malformed IDs cannot exist; answer before touching the cache or DB.
  if (!LINK_ID_PATTERN.test(id)) {
    return c.json({ error: 'リンクが見つかりませんでした。' }, 404)
  }

  // The shared DOM types omit Workers' caches.default.
  const cache = (caches as unknown as { default: Cache }).default
  // Key on the path alone so query strings cannot bypass the cache.
  const cacheKey = new Request(new URL(`/api/manga/${id}`, c.req.url).toString(), {
    method: 'GET',
  })
  const cached = await cache.match(cacheKey)
  if (cached) {
    return cached
  }

  let row = (await c.env.DB.prepare(
    'SELECT id, author_did, title, start_side, original_post_uri, record_cid, created_at FROM manga_links WHERE id = ?',
  )
    .bind(id)
    .first()) as MangaRow | null

  if (!row) {
    return c.json({ error: 'リンクが見つかりませんでした。' }, 404)
  }

  if (row.original_post_uri === 'pending') {
    const repaired = await tryRepairPendingLink(c, row)
    if (!repaired) {
      return c.json({ error: 'このリンクはまだ作成が完了していません。' }, 404)
    }
    row = repaired
  }

  const agent = publicAgent(c.env)
  let thread: Awaited<ReturnType<typeof fetchMangaThread>>
  try {
    thread = await fetchMangaThread(agent, row.original_post_uri)
  } catch (err) {
    console.error(err)
    if (isNotFoundError(err)) {
      const notFound = c.json({ error: '元の投稿が削除されたか非公開です。' }, 404)
      notFound.headers.set(
        'Cache-Control',
        `public, max-age=0, s-maxage=${POST_GONE_CACHE_SECONDS}`,
      )
      c.executionCtx.waitUntil(cache.put(cacheKey, notFound.clone()))
      return notFound
    }
    return c.json({ error: 'スレッド取得に失敗しました。' }, 502)
  }

  const response = c.json({
    id: row.id,
    title: row.title ?? undefined,
    pages: thread.pages,
    startSide: row.start_side === 'left' ? 'left' : 'right',
    originalPostUri: row.original_post_uri,
    hasSensitive: thread.hasSensitive,
    author: thread.author,
    // Only verified records have a stored CID.
    recordCid: row.record_cid ?? undefined,
  })
  response.headers.set(
    'Cache-Control',
    `public, max-age=30, s-maxage=${VIEWER_CACHE_SECONDS}`,
  )
  c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()))
  return response
})

type ManagedLinkRow = {
  id: string
  title: string | null
  start_side: string | null
  original_post_uri: string
  record_cid: string | null
  state: string
  created_at: number | null
}

// Bound list size, including expired reservations retained for recovery.
const MANAGE_LIST_LIMIT = 200

app.get('/api/manage/links', async (c) => {
  const authorDid = await authenticate(c)

  try {
    await purgeExpiredPending(c.env.DB, authorDid)
    const result = await c.env.DB.prepare(
      `SELECT id, title, start_side, original_post_uri, record_cid, state, created_at FROM manga_links WHERE author_did = ? ORDER BY created_at DESC LIMIT ${MANAGE_LIST_LIMIT}`,
    )
      .bind(authorDid)
      .all()
    const links = ((result.results ?? []) as ManagedLinkRow[]).map((row) => ({
      id: row.id,
      title: row.title ?? undefined,
      startSide: row.start_side === 'left' ? 'left' : 'right',
      originalPostUri: row.original_post_uri,
      recordCid: row.record_cid ?? undefined,
      state: row.state === 'pending' ? 'pending' : 'active',
      createdAt: typeof row.created_at === 'number' ? row.created_at : undefined,
      viewerUrl: viewerUrlFor(c.env, row.id),
    }))
    return c.json({ links })
  } catch (err) {
    console.error(err)
    return c.json({ error: 'リンク一覧の取得に失敗しました。' }, 500)
  }
})

app.delete('/api/manage/links/:id', async (c) => {
  const authorDid = await authenticate(c)

  const id = c.req.param('id')
  if (!LINK_ID_PATTERN.test(id)) {
    return c.json({ error: 'idが不正です。' }, 400)
  }

  try {
    // Return the same response for another author's ID and a missing ID.
    const result = await c.env.DB.prepare(
      'DELETE FROM manga_links WHERE id = ? AND author_did = ?',
    )
      .bind(id, authorDid)
      .run()
    if (!result.meta.changes) {
      return c.json({ error: 'リンクが見つかりませんでした。' }, 404)
    }
  } catch (err) {
    console.error(err)
    return c.json({ error: 'リンクの削除に失敗しました。' }, 500)
  }

  // Deleted links remain available in the viewer cache until its TTL expires.
  return c.json({ ok: true })
})

// The client deletes the PDS record; this endpoint clears its stored verification.
app.delete('/api/manage/links/:id/record', async (c) => {
  const authorDid = await authenticate(c)

  const id = c.req.param('id')
  if (!LINK_ID_PATTERN.test(id)) {
    return c.json({ error: 'idが不正です。' }, 400)
  }
  // Match the deleted version so a concurrent record edit retains its verification.
  const expectedCid = (c.req.query('expectedCid') ?? '').trim()
  if (!isLikelyCid(expectedCid)) {
    return c.json({ error: 'expectedCidが必要です。' }, 400)
  }

  try {
    const result = await c.env.DB.prepare(
      'UPDATE manga_links SET record_cid = NULL WHERE id = ? AND author_did = ? AND record_cid = ?',
    )
      .bind(id, authorDid, expectedCid)
      .run()
    if (!result.meta.changes) {
      const row = (await c.env.DB.prepare(
        'SELECT id, author_did, title, start_side, original_post_uri, record_cid FROM manga_links WHERE id = ?',
      )
        .bind(id)
        .first()) as MangaRow | null
      if (!row || row.author_did !== authorDid) {
        return c.json({ error: 'リンクが見つかりませんでした。' }, 404)
      }
      // A retry after a lost response finds the record already detached.
      if (row.record_cid === null) {
        return c.json({ ok: true })
      }
      return c.json(
        { error: '別の更新と競合しました。ページを再読み込みしてください。' },
        409,
      )
    }
  } catch (err) {
    console.error(err)
    return c.json({ error: 'レコード情報の更新に失敗しました。' }, 500)
  }

  return c.json({ ok: true })
})

app.notFound((c) => c.json({ error: '見つかりませんでした。' }, 404))

app.onError((err, c) => {
  // Clients parse all API responses as JSON, including HTTPException errors.
  if (err instanceof HTTPException) {
    return c.json({ error: err.message }, err.status)
  }
  console.error(err)
  return c.json({ error: 'サーバーエラーが発生しました。' }, 500)
})
