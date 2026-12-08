import { NextResponse } from 'next/server'
import { authorize } from '@/lib/publish/auth'
import { SLUG_RE, siteStore } from '@/lib/publish/store'

/** Published sites post from their own (sandboxed or custom-domain) origin, so this endpoint accepts any origin. */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}

const WINDOW_MS = 60_000
const MAX_PER_WINDOW = 20
const hits = new Map<string, { count: number; reset: number }>()

function limited(key: string): boolean {
  const now = Date.now()
  const hit = hits.get(key)
  if (!hit || hit.reset < now) {
    if (hits.size > 5000) hits.clear()
    hits.set(key, { count: 1, reset: now + WINDOW_MS })
    return false
  }
  hit.count++
  return hit.count > MAX_PER_WINDOW
}

type Ctx = { params: Promise<{ site: string }> }

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS })
}

export async function POST(req: Request, { params }: Ctx) {
  const { site } = await params
  const reply = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: CORS })
  if (!SLUG_RE.test(site)) return reply(404, { ok: false })
  const ip = (req.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0].trim()
  if (limited(`${site}:${ip}`)) return reply(429, { ok: false, error: 'Too many submissions. Try again in a minute.' })

  const raw = await req.text()
  if (raw.length > 32_000) return reply(413, { ok: false })
  let body: { form?: unknown; page?: unknown; data?: unknown }
  try {
    body = JSON.parse(raw)
  } catch {
    return reply(400, { ok: false })
  }
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) return reply(400, { ok: false })
  const data: Record<string, string> = {}
  for (const [k, v] of Object.entries(body.data as Record<string, unknown>).slice(0, 50)) data[k.slice(0, 100)] = String(v ?? '').slice(0, 5000)

  try {
    const store = siteStore()
    if (!(await store.getSite(site))) return reply(404, { ok: false })
    await store.addSubmission(site, { form: String(body.form ?? 'Form').slice(0, 120), page: String(body.page ?? '').slice(0, 300), data })
    return reply(200, { ok: true })
  } catch (error) {
    console.error('[forms] failed to save submission', error)
    return reply(500, { ok: false })
  }
}

/** Lists submissions for the site owner inside the editor. */
export async function GET(req: Request, { params }: Ctx) {
  const { site } = await params
  if (!SLUG_RE.test(site)) return NextResponse.json({ ok: false }, { status: 404 })
  const access = await authorize(req)
  if (!access.ok) return NextResponse.json({ ok: false, error: access.error }, { status: access.status })
  try {
    const store = siteStore()
    const record = await store.getSite(site)
    if (!record) return NextResponse.json({ ok: true, submissions: [] })
    if (record.ownerId && record.ownerId !== access.userId) return NextResponse.json({ ok: false, error: 'This site belongs to another account.' }, { status: 403 })
    return NextResponse.json({ ok: true, submissions: await store.listSubmissions(site) })
  } catch (error) {
    console.error('[forms] failed to list submissions', error)
    return NextResponse.json({ ok: false, error: 'Could not load submissions.' }, { status: 500 })
  }
}
