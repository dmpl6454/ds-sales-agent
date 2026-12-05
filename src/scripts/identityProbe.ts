/**
 *   pnpm tsx src/scripts/identityProbe.ts <handle>
 *
 * READ-ONLY diagnostic for "could not confirm which account @x is logged in as" (5 Dec 2026:
 * web_form_data began answering a 632 KB HTML page and users/<id>/info a 429 for every page,
 * and `ig:login` printed "Still not logged in" — which `loggedInAs` also prints when identity
 * is merely UNKNOWN, so that line is not evidence of a dead session).
 *
 * Opens the account's own profile the way the agent does (Patchright, never plain Chrome),
 * looks at instagram.com, then asks a handful of first-party identity endpoints ONCE each,
 * 3 s apart, and prints only SHAPES: status, content type, size, JSON key names, and whether
 * the expected handle appears. Never prints cookie values, form values, email or phone.
 * Writes nothing to the database. Close nothing else; the agent's Chrome must not hold this
 * profile (turn Autopilot off first).
 */
import { IG_APP_ID, launchProfile, sessionUserId } from '@/outreach/browser/session'

const handle = (process.argv[2] ?? '').replace(/^@/, '').toLowerCase()
if (!/^[a-z0-9._]{1,30}$/.test(handle)) {
  console.error('usage: identityProbe.ts <handle>')
  process.exit(2)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const context = await launchProfile(handle)
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await sleep(6000)
    const cookies = await context.cookies('https://www.instagram.com')
    const names = new Set(cookies.map((c) => c.name))
    const id = await sessionUserId(page)
    const passwordFields = await page.locator('input[type="password"]').count().catch(() => -1)
    const html = await page.content().catch(() => '')
    console.log('\n== the page ==')
    console.log('url          ', page.url().replace(/\?.*$/, ''))
    console.log('title        ', await page.title().catch(() => '?'))
    console.log('password box ', passwordFields, passwordFields > 0 ? '(a login form is showing)' : '(no login form)')
    console.log('cookies      ', ['sessionid', 'ds_user_id', 'csrftoken', 'mid', 'ig_did', 'datr'].map((n) => `${n}=${names.has(n) ? 'yes' : 'NO'}`).join(' '))
    console.log('page names   ', `"username":"${handle}" appears ${html.split(`"username":"${handle}"`).length - 1}x;`, id ? `user id appears ${html.split(id).length - 1}x` : 'no user id cookie')
    /* The page's own copy of "who is signed in": print each place the handle appears, with the
       user id and any long number masked, so a reader can be built from OBSERVED bytes. */
    let at = -1, n = 0
    while ((at = html.indexOf(`"username":"${handle}"`, at + 1)) !== -1 && n++ < 5) {
      let w = html.slice(Math.max(0, at - 220), at + 220)
      if (id) w = w.split(id).join('<SESSION_USER_ID>')
      w = w.replace(/\d{9,}/g, '<NUM>').replace(/https?:\/\/[^"\s]+/g, '<URL>').replace(/\s+/g, ' ')
      console.log(`  [${n}] …${w}…`)
    }
    const checkpoint = /challenge|checkpoint|suspended|confirm it.s you|suspicious/i.test(page.url() + ' ' + (await page.title().catch(() => '')))
    if (checkpoint) console.log('!! the page looks like a CHECKPOINT — stop and report this')

    if (!id) return
    const csrf = cookies.find((c) => c.name === 'csrftoken')?.value ?? ''
    const base = { 'x-ig-app-id': IG_APP_ID }
    const xhr = { ...base, 'x-requested-with': 'XMLHttpRequest', 'x-csrftoken': csrf, referer: 'https://www.instagram.com/' }
    const probes: [string, string, Record<string, string>][] = [
      ['web_form_data (as the agent asks)', 'https://www.instagram.com/api/v1/accounts/edit/web_form_data/', base],
      ['web_form_data (+XHR headers)', 'https://www.instagram.com/api/v1/accounts/edit/web_form_data/', xhr],
      ['users/<id>/info (+XHR headers)', `https://www.instagram.com/api/v1/users/${id}/info/`, xhr],
      ['i.instagram users/<id>/info', `https://i.instagram.com/api/v1/users/${id}/info/`, base],
      ['web_profile_info for this handle', `https://www.instagram.com/api/v1/users/web_profile_info/?username=${handle}`, xhr],
    ]
    console.log('\n== identity endpoints (one request each, 3 s apart) ==')
    for (const [name, url, headers] of probes) {
      await sleep(3000)
      try {
        const res = await page.request.get(url, { headers })
        const ct = res.headers()['content-type'] ?? ''
        const body = await res.text()
        let shape = ''
        try {
          const o = JSON.parse(body) as Record<string, unknown>
          const fd = o.form_data as Record<string, unknown> | undefined
          const user = (o.user ?? (o.data as Record<string, unknown> | undefined)?.user) as Record<string, unknown> | undefined
          shape = `keys=${Object.keys(o).slice(0, 12).join(',')}` +
            (fd ? ` form_data.username=${fd.username === handle ? 'MATCHES' : fd.username ? 'other' : 'absent'}` : '') +
            (user ? ` user.username=${user.username === handle ? 'MATCHES' : user.username ? 'other' : 'absent'}` : '') +
            (typeof o.message === 'string' ? ` message="${o.message.slice(0, 80)}"` : '') +
            (typeof o.status === 'string' ? ` status=${o.status}` : '')
        } catch {
          shape = `not JSON; "username":"${handle}" appears ${body.split(`"username":"${handle}"`).length - 1}x`
        }
        console.log(`${name.padEnd(36)} HTTP ${res.status()} ${ct.split(';')[0]} ${body.length}b  ${shape}`)
      } catch (e) {
        console.log(`${name.padEnd(36)} threw ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  } finally {
    await context.close()
  }
}
main().then(() => process.exit(0), (e) => { console.error('FAILED:', e instanceof Error ? e.message : e); process.exit(1) })
