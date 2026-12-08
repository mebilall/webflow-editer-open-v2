import { NextResponse } from 'next/server'
import { authorize, publishMode } from '@/lib/publish/auth'
import { APP_HOST_RE, attachDomain } from '@/lib/publish/domains'
import { SLUG_RE, type SiteFileInput, isSafePath, normalizeDomain, siteStore } from '@/lib/publish/store'

const MAX_BYTES = 4_300_000
const MAX_FILES = 600
const ALLOWED_EXT = /\.(html|css|js|json|xml|txt|svg)$/i

const fail = (status: number, error: string) => NextResponse.json({ ok: false, error }, { status })

export async function GET() {
  const store = siteStore()
  return NextResponse.json({
    mode: publishMode(),
    storage: store.kind,
    persistent: store.persistent,
    managedDomains: !!(process.env.VERCEL_TOKEN && process.env.VERCEL_PROJECT_ID),
  })
}

export async function POST(req: Request) {
  const access = await authorize(req)
  if (!access.ok) return fail(access.status, access.error)

  const raw = await req.text()
  if (raw.length > MAX_BYTES) return fail(413, 'This site is too large to publish in one request. Host large images by URL instead of uploading them into the project.')
  let body: { slug?: unknown; name?: unknown; domain?: unknown; files?: unknown }
  try {
    body = JSON.parse(raw)
  } catch {
    return fail(400, 'The publish request was not valid JSON.')
  }

  const slug = typeof body.slug === 'string' ? body.slug : ''
  if (!SLUG_RE.test(slug)) return fail(400, 'Use 1–50 lowercase letters, numbers or dashes for the site address.')
  const domain = normalizeDomain(typeof body.domain === 'string' ? body.domain : '')
  if (domain === null) return fail(400, 'That custom domain is not a valid hostname, for example www.example.com.')
  if (domain && APP_HOST_RE.test(domain)) return fail(400, 'Use a domain you own as the custom domain.')

  const input = Array.isArray(body.files) ? body.files : []
  if (!input.length || input.length > MAX_FILES) return fail(400, `A site needs between 1 and ${MAX_FILES} files.`)
  const files: SiteFileInput[] = []
  for (const f of input) {
    if (typeof f?.path !== 'string' || typeof f?.content !== 'string' || !isSafePath(f.path) || !ALLOWED_EXT.test(f.path)) {
      return fail(400, `The file "${String(f?.path).slice(0, 80)}" cannot be published.`)
    }
    files.push({ path: f.path, content: f.content })
  }
  if (!files.some((f) => f.path === 'index.html')) return fail(400, 'The site has no home page.')

  try {
    const store = siteStore()
    const existing = await store.getSite(slug)
    if (existing?.ownerId && existing.ownerId !== access.userId) return fail(409, 'That site address is already taken. Choose another one.')
    if (domain) {
      const holder = await store.findByDomain(domain)
      if (holder && holder.slug !== slug) return fail(409, 'That custom domain is already connected to another site.')
    }
    const updatedAt = new Date().toISOString()
    await store.putSite({ slug, name: typeof body.name === 'string' ? body.name.slice(0, 120) : slug, domain, ownerId: access.userId ?? existing?.ownerId ?? null, updatedAt }, files)
    return NextResponse.json({
      ok: true,
      slug,
      path: `/sites/${slug}/index.html`,
      publishedAt: updatedAt,
      storage: store.kind,
      persistent: store.persistent,
      domain: domain ? await attachDomain(domain) : null,
    })
  } catch (error) {
    console.error('[publish] failed', error)
    return fail(500, 'Publishing failed while saving the site. If Supabase is connected, check that the migration in supabase/migrations has been run.')
  }
}
