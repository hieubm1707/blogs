// Build the PDF CVs from the frontmatter of index.md and vi/index.md:
// public/cv.pdf (English) and public/cv-vi.pdf (Vietnamese).
// Renders an HTML page per locale and prints it with headless Chrome.
// Set CHROME_PATH if Chrome/Chromium is not found. Usage: pnpm cv
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import matter from 'gray-matter'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const TARGETS = [
  { lang: 'en', src: 'index.md', out: 'public/cv.pdf' },
  { lang: 'vi', src: 'vi/index.md', out: 'public/cv-vi.pdf' }
]

const LABELS = {
  en: { summary: 'Summary', exp: 'Work Experience', skills: 'Skills', projects: 'Projects', edu: 'Education', cert: 'Certifications', ai: 'AI-assisted', uni: 'Built during university' },
  vi: { summary: 'Giới thiệu', exp: 'Kinh nghiệm làm việc', skills: 'Kỹ năng', projects: 'Dự án', edu: 'Học vấn', cert: 'Chứng chỉ', ai: 'AI hỗ trợ', uni: 'Dự án thời đại học' }
}

const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const bare = (u) => u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')
const ICONS = {
  email: '<path fill="none" stroke="currentColor" stroke-width="2" d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/><path fill="none" stroke="currentColor" stroke-width="2" d="M22 6l-10 7L2 6"/>',
  phone: '<path fill="none" stroke="currentColor" stroke-width="2" d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>',
  github: '<path fill="currentColor" d="M12 .3a12 12 0 0 0-3.8 23.38c.6.12.83-.26.83-.57l-.02-2.04c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.33-1.76-1.33-1.76-1.09-.74.08-.73.08-.73 1.2.08 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5 1 .1-.78.42-1.3.76-1.6-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.14-.3-.54-1.52.1-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.64 1.66.24 2.88.12 3.18a4.65 4.65 0 0 1 1.23 3.22c0 4.61-2.8 5.63-5.48 5.92.42.36.81 1.1.81 2.22l-.01 3.29c0 .31.21.69.82.57A12 12 0 0 0 12 .3"/>',
  linkedin: '<path fill="currentColor" d="M20.45 20.45h-3.56v-5.57c0-1.33-.02-3.04-1.85-3.04-1.85 0-2.14 1.45-2.14 2.94v5.67H9.35V9h3.41v1.56h.05c.48-.9 1.64-1.85 3.37-1.85 3.6 0 4.27 2.37 4.27 5.46v6.28zM5.34 7.43a2.06 2.06 0 1 1 0-4.13 2.06 2.06 0 0 1 0 4.13zm1.78 13.02H3.56V9h3.56v11.45zM22.22 0H1.77C.79 0 0 .77 0 1.73v20.54C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.73V1.73C24 .77 23.2 0 22.22 0z"/>'
}
const contact = (icon, href, text) =>
  `<a href="${href}"><svg viewBox="0 0 24 24">${ICONS[icon]}</svg>${esc(text)}</a>`
const techs = (list) => (list ? `<div class="techs">${list.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` : '')

function renderHtml(cv, lang) {
  const L = LABELS[lang]
  const avatar = 'data:image/png;base64,' + fs.readFileSync(path.join(root, 'public', cv.avatar)).toString('base64')

  const experiences = cv.experiences.map((e) => `
    <div class="item exp">
      <div class="row"><div><b>${esc(e.role)}</b> · ${esc(e.company)}</div><div class="period">${esc(e.period)}</div></div>
      ${e.description ? `<p class="desc">${esc(e.description)}</p>` : ''}
      <ul>${(e.achievements || []).map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
      ${techs(e.techs)}
    </div>`).join('')

  const skills = cv.skillGroups.map((g) => `
    <div class="skill"><b>${esc(g.category)}:</b> ${g.items.map(esc).join(', ')}</div>`).join('')

  const projects = cv.projects.map((p) => `
    <div class="item project">
      <div class="row"><div><b>${esc(p.name)}</b>${p.github ? ` · <a href="${p.github}">${esc(bare(p.github))}</a>` : ''}</div><div class="period">${esc(p.period || '')}</div></div>
      <p class="desc">${esc(p.description)}</p>
      ${p.aiTools ? `<p class="ai">${L.ai}: <b>${esc(p.aiTools)}</b></p>` : ''}
      ${techs(p.techs)}
    </div>`).join('')

  const education = cv.education.map((e) => `
    <div class="item">
      <div class="row"><div><b>${esc(e.degree)}</b> · ${esc(e.school)}</div><div class="period">${esc(e.period)}</div></div>
      ${e.description ? `<p class="desc">${esc(e.description)}</p>` : ''}
      ${e.projects ? `<p class="desc"><b>${L.uni}:</b></p><ul>${e.projects.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
    </div>`).join('')

  const certs = (cv.certifications || []).map((c) => `<div>${esc(c.title)}${c.issuer ? ` · ${esc(c.issuer)}` : ''}</div>`).join('')

  const html = `<!doctype html>
  <html lang="${lang}"><head><meta charset="utf-8"><title>${esc(cv.name)} - CV</title>
  <style>
    @page { size: A4; margin: 14mm 14mm 14mm 14mm; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, 'Helvetica Neue', Arial, sans-serif; font-size: 9.6pt; line-height: 1.42; color: #1f2937; }
    a { color: #047857; text-decoration: none; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding-bottom: 10px; border-bottom: 2px solid #10b981; }
    .who { display: flex; gap: 16px; align-items: center; }
    header img { width: 72px; height: 72px; border-radius: 50%; object-fit: cover; }
    h1 { margin: 0; font-size: 21pt; line-height: 1.1; color: #111827; }
    .headline { color: #047857; font-weight: 600; font-size: 11pt; margin-top: 2px; }
    .location { margin-top: 4px; color: #4b5563; font-size: 8.8pt; }
    .contacts { display: flex; flex-direction: column; gap: 3px; font-size: 8.8pt; }
    .contacts a { display: flex; align-items: center; gap: 6px; color: #374151; }
    .contacts svg { width: 11px; height: 11px; flex: none; color: #047857; }
    h2 { font-size: 11pt; text-transform: uppercase; letter-spacing: .06em; color: #047857; margin: 14px 0 6px; padding-bottom: 3px; border-bottom: 1px solid #d1d5db; break-after: avoid; }
    .item { margin-bottom: 9px; break-inside: avoid; }
    .item.exp { break-inside: auto; }
    li, .row, .techs { break-inside: avoid; }
    .row { display: flex; justify-content: space-between; gap: 12px; }
    .period { color: #6b7280; font-size: 8.6pt; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .desc { margin: 2px 0 0; color: #374151; }
    ul { margin: 3px 0 0; padding-left: 16px; }
    li { margin: 1px 0; }
    .techs { margin-top: 4px; display: flex; flex-wrap: wrap; gap: 3px; }
    .techs span { font-size: 7.6pt; padding: 1px 6px; border-radius: 3px; background: #ecfdf5; color: #065f46; }
    .skill { margin-bottom: 3px; }
    .projects { display: grid; grid-template-columns: 1fr 1fr; column-gap: 18px; }
    .project .desc { font-size: 9pt; }
    .ai { margin: 2px 0 0; font-size: 8.6pt; color: #4b5563; }
    .ai b { color: #047857; }
  </style></head><body>
  <header>
    <div class="who">
      <img src="${avatar}" alt="">
      <div>
        <h1>${esc(cv.name)}</h1>
        <div class="headline">${esc(cv.headline)}</div>
        <div class="location">${esc(cv.location)}</div>
      </div>
    </div>
    <div class="contacts">
      ${contact('email', `mailto:${cv.email}`, cv.email)}
      ${cv.phone ? contact('phone', `tel:${cv.phone.replace(/\s/g, '')}`, cv.phone) : ''}
      ${contact('github', cv.github, bare(cv.github))}
      ${contact('linkedin', cv.linkedin, bare(cv.linkedin))}
    </div>
  </header>
  <h2>${L.summary}</h2><p class="desc">${esc(cv.bio)}</p>
  <h2>${L.exp}</h2>${experiences}
  <h2>${L.skills}</h2>${skills}
  <h2>${L.projects}</h2><div class="projects">${projects}</div>
  <h2>${L.edu}</h2>${education}
  ${certs ? `<h2>${L.cert}</h2>${certs}` : ''}
  </body></html>`
  return html
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe'
  ]
  const found = candidates.find((p) => p && fs.existsSync(p))
  if (!found) throw new Error('Chrome/Chromium not found; set CHROME_PATH')
  return found
}

const chrome = findChrome()
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-'))
for (const { lang, src, out } of TARGETS) {
  const cv = matter(fs.readFileSync(path.join(root, src), 'utf8')).data
  const htmlFile = path.join(tmp, `cv-${lang}.html`)
  fs.writeFileSync(htmlFile, renderHtml(cv, lang))
  execFileSync(chrome, [
    '--headless',
    '--disable-gpu',
    '--no-pdf-header-footer',
    `--print-to-pdf=${path.join(root, out)}`,
    'file://' + htmlFile
  ], { stdio: 'ignore' })
  console.log(`${src} -> ${out}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
