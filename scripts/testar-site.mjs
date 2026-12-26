/**
 * O site percorrido num browser verdadeiro, contra o build que se publica.
 *
 *   npm run test:site
 *
 * O servidor é a fingir: as respostas do Supabase e do R2 são dadas aqui, para se
 * poder testar o que não se consegue provocar à mão, como um link revogado, uma
 * sessão expirada ou o servidor em baixo. Nenhum pedido sai desta máquina.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { chromium } from 'playwright'

const RAIZ = fileURLToPath(new URL('../', import.meta.url))
const DIST = join(RAIZ, 'node_modules/.cache/testar-site')
const SB = 'https://supabase.teste'
const R2 = 'https://r2.teste'
const ESTAT = 'https://estatisticas.teste/script.js'

execFileSync(process.execPath, [
  join(RAIZ, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', DIST, '--emptyOutDir', '--logLevel', 'error',
], {
  cwd: RAIZ,
  stdio: 'inherit',
  env: {
    ...process.env,
    VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'chave-de-teste',
    VITE_R2_PUBLIC_URL: `${R2}/site`, VITE_ANALYTICS_SRC: ESTAT, VITE_ANALYTICS_ID: 'teste',
  },
})

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.webp': 'image/webp', '.avif': 'image/avif', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json',
}
const servidor = createServer(async (req, res) => {
  const caminho = decodeURIComponent(req.url.split('?')[0])
  const alvo = join(DIST, caminho)
  const f = extname(caminho) ? alvo : join(DIST, 'index.html')
  if (!existsSync(f)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': MIME[extname(f)] ?? 'application/octet-stream' })
  res.end(await readFile(f))
})
await new Promise((r) => servidor.listen(0, '127.0.0.1', r))
const BASE = `http://127.0.0.1:${servidor.address().port}`

const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {},
)

// ── O servidor a fingir ─────────────────────────────────────────────────────
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)
const foto = (id, fileName, extra = {}) => ({
  id, fileName, contentType: 'image/png', width: 3000, height: 2000, sizeBytes: PIXEL.length,
  url: `${R2}/${id}`, thumbUrl: `${R2}/${id}?t`, downloadUrl: `${R2}/${id}?d`,
  previewUrl: null, previewType: null, previewBytes: null, previewDownloadUrl: null, ...extra,
})
const GALERIA = {
  gallery: {
    id: 'g', slug: 'ana-e-tiago', title: 'Ana & Tiago', clientName: 'Ana e Tiago', message: null,
    downloadEnabled: true, coverTitle: null, coverFont: 'serif', logoVariant: 'white',
    coverUrl: `${R2}/1`, coverIsVideo: false, expiresAt: null,
  },
  photos: [
    foto('1', 'IMG.jpg'), foto('2', 'img.JPG'),
    foto('3', 'filme.mp4', {
      contentType: 'video/mp4', sizeBytes: 5e8, thumbUrl: `${R2}/3?t`,
      previewUrl: `${R2}/3?p`, previewType: 'video/mp4', previewBytes: 1e7, previewDownloadUrl: `${R2}/3?l`,
    }),
  ],
  favorites: [], expiresIn: 7200, logToken: 'comprovativo',
}

/** Uma página nova, com o que lá for preciso fingir. `acesso` decide a resposta da galeria. */
async function abrir({ acesso, contexto = {}, antes, atrasoR2 = 0 } = {}) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', locale: 'pt-PT', ...contexto,
  })
  const pedidos = []
  const externos = []
  await ctx.route((u) => u.origin !== BASE, async (rota) => {
    const pedido = rota.request()
    const url = new URL(pedido.url())
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    if (pedido.method() === 'OPTIONS') return rota.fulfill({ status: 204, headers: cors })
    if (url.pathname.endsWith('/gallery-access')) {
      const corpo = pedido.postDataJSON()
      pedidos.push(corpo)
      const { status = 200, body = GALERIA, espera = 0 } = acesso?.(corpo) ?? {}
      if (espera) await new Promise((r) => setTimeout(r, espera))
      return rota.fulfill({ status, headers: cors, json: body }).catch(() => {})
    }
    if (url.origin === SB) return rota.fulfill({ headers: cors, json: [] })
    if (url.href === ESTAT) return rota.fulfill({ contentType: 'text/javascript', body: 'window.estatisticasCarregadas = true' })
    if (url.origin === R2) {
      if (atrasoR2) await new Promise((r) => setTimeout(r, atrasoR2))
      return rota.fulfill({ headers: cors, contentType: 'image/png', body: PIXEL }).catch(() => {})
    }
    externos.push(url.href)
    return rota.abort()
  })
  const p = await ctx.newPage()
  p.setDefaultTimeout(8000)
  const erros = []
  p.on('pageerror', (e) => erros.push(e.message))
  p.on('console', (m) => { if (m.type() === 'error') erros.push(m.text()) })
  if (antes) await p.addInitScript(antes)
  return { ctx, p, pedidos, erros, externos }
}

const verifica = (condicao, mensagem) => { if (!condicao) throw new Error(mensagem) }
const sessao = 'nebula-gallery-ana-e-tiago'
const semIntro = () => sessionStorage.setItem('nebula-intro-ana-e-tiago', '1')
const recusa = () => ({ status: 401, body: { error: 'invalid_credentials' } })

const testes = {
  async 'o link com segredo abre sem mostrar o formulário e limpa o endereço'() {
    const { ctx, p, pedidos } = await abrir({ acesso: () => ({ espera: 700 }) })
    await p.goto(`${BASE}/galeria/Ana-E-Tiago?k=abc`)
    await p.getByRole('status').waitFor()
    verifica(await p.locator('#gallery-password').count() === 0, 'pediu password a quem veio pelo link')
    await p.waitForURL('**/galeria/ana-e-tiago/ver')
    verifica(!p.url().includes('abc'), 'o segredo ficou no endereço')
    verifica(pedidos[0].token === 'abc' && !pedidos[0].password, 'não mandou o segredo')
    await ctx.close()
  },

  async 'a sessão expirada renova-se sozinha a quem entrou por link'() {
    const { ctx, p, pedidos } = await abrir()
    await p.goto(`${BASE}/en/gallery/ana-e-tiago?k=abc`)
    await p.waitForURL('**/en/gallery/ana-e-tiago/view')
    await p.evaluate((k) => {
      const s = JSON.parse(sessionStorage.getItem(k))
      sessionStorage.setItem(k, JSON.stringify({ ...s, expiresAt: 0 }))
    }, sessao)
    const outra = p.waitForResponse('**/gallery-access')
    await p.reload()
    await outra
    await p.waitForURL('**/en/gallery/ana-e-tiago/view')
    verifica(pedidos.length === 2 && pedidos[1].token === 'abc', `pedidos: ${JSON.stringify(pedidos)}`)
    await ctx.close()
  },

  async 'sair esquece o segredo e não deixa ninguém à frente de uma porta sem chave'() {
    const { ctx, p } = await abrir({ antes: semIntro })
    await p.goto(`${BASE}/galeria/ana-e-tiago?k=abc`)
    await p.getByRole('button', { name: 'Sair', exact: true }).click()
    await p.waitForURL(`${BASE}/`)
    verifica(await p.evaluate(() => Object.keys(sessionStorage).every((k) => !/segredo|nebula-gallery/.test(k))), 'ficou alguma coisa guardada')
    await ctx.close()
  },

  async 'um link revogado diz que já não serve, e o servidor em baixo diz outra coisa'() {
    const a = await abrir({ acesso: recusa })
    await a.p.goto(`${BASE}/galeria/ana-e-tiago?k=velho`)
    await a.p.getByRole('alert').filter({ hasText: 'já não abre a galeria' }).waitFor()
    await a.p.locator('#gallery-password').waitFor()
    await a.ctx.close()
    const b = await abrir({ acesso: () => ({ status: 500, body: { error: 'server_error' } }) })
    await b.p.goto(`${BASE}/galeria/ana-e-tiago?k=bom`)
    await b.p.getByRole('alert').filter({ hasText: 'neste momento' }).waitFor()
    await b.ctx.close()
  },

  async 'a password certa entra mesmo quando o browser não deixa guardar nada'() {
    const { ctx, p } = await abrir({
      acesso: (c) => (c.password === 'certa' ? {} : recusa()),
      antes: () => { Storage.prototype.setItem = () => { throw new DOMException('cheio', 'QuotaExceededError') } },
    })
    await p.goto(`${BASE}/galeria/ana-e-tiago`)
    await p.locator('#gallery-password').fill('errada')
    await p.keyboard.press('Enter')
    await p.getByRole('alert').waitFor()
    await p.locator('#gallery-password').fill('certa')
    await p.keyboard.press('Enter')
    await p.waitForURL('**/ver')
    await p.getByRole('heading', { name: /Ana/ }).first().waitFor()
    await ctx.close()
  },

  async 'escolher a versão do vídeo aparece por cima da fotografia em grande'() {
    const { ctx, p } = await abrir({ antes: semIntro })
    await p.goto(`${BASE}/galeria/ana-e-tiago?k=abc`)
    const mini = p.getByRole('button', { name: 'Abrir filme.mp4' })
    await mini.click()
    const visor = p.getByRole('dialog', { name: 'filme.mp4' })
    await visor.getByRole('button', { name: 'Descarregar', exact: true }).click()
    const leve = p.getByRole('button', { name: /Versão leve/ })
    await leve.waitFor()
    await p.waitForTimeout(250)
    const porCima = await leve.evaluate((el) => {
      const r = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })
    verifica(porCima, 'a janela ficou por trás')
    await p.keyboard.press('Escape')
    await leve.waitFor({ state: 'detached' })
    verifica(await visor.isVisible(), 'o Escape fechou as duas janelas')
    await p.keyboard.press('Escape')
    await visor.waitFor({ state: 'detached' })
    verifica(await mini.evaluate((el) => el === document.activeElement), 'o foco não voltou à miniatura')
    await ctx.close()
  },

  async 'o dedo passa as fotografias, e só quando o gesto é deitado'() {
    const { ctx, p } = await abrir({
      antes: semIntro, contexto: { viewport: { width: 390, height: 800 }, hasTouch: true },
    })
    await p.goto(`${BASE}/galeria/ana-e-tiago?k=abc`)
    await p.getByRole('button', { name: 'Abrir IMG.jpg', exact: true }).click()
    const gesto = (dx, dy) => p.getByRole('dialog').evaluate((el, [x, y]) => {
      const t = (cx, cy) => new Touch({ identifier: 1, target: el, clientX: cx, clientY: cy })
      el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [t(200, 400)], changedTouches: [t(200, 400)] }))
      el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [t(200 + x, 400 + y)] }))
    }, [dx, dy])
    await gesto(-120, 10)
    await p.getByText('2 / 3').waitFor()
    await gesto(-80, 200)
    await gesto(-20, 0)
    await p.waitForTimeout(150)
    verifica(await p.getByText('2 / 3').isVisible(), 'mudou com um gesto que não era de mudar')
    await gesto(120, 0)
    await p.getByText('1 / 3').waitFor()
    await ctx.close()
  },

  async 'o ZIP fala a língua da página e não perde nomes que só mudam nas maiúsculas'() {
    const { ctx, p } = await abrir({ antes: semIntro, atrasoR2: 150 })
    await p.goto(`${BASE}/en/gallery/ana-e-tiago?k=abc`)
    const entrega = p.waitForEvent('download')
    await p.getByRole('button', { name: 'Download everything' }).click()
    await p.getByRole('button', { name: /^Downloading \d\/3/ }).waitFor()
    const nomes = Object.keys(unzipSync(await readFile(await (await entrega).path())))
    verifica(nomes.length === 3 && new Set(nomes.map((n) => n.toLowerCase())).size === 3, nomes.join(', '))
    await ctx.close()
  },

  async 'as estatísticas não vêem galerias nem casamentos'() {
    const a = await abrir({ acesso: recusa })
    await a.p.goto(`${BASE}/galeria/ana-e-tiago?k=segredo`)
    await a.p.getByRole('alert').waitFor()
    verifica(!(await a.p.evaluate(() => window.estatisticasCarregadas)), 'o script carregou com o segredo no endereço')
    await a.ctx.close()
    const b = await abrir()
    await b.p.goto(`${BASE}/sobre`)
    await b.p.waitForFunction(() => window.estatisticasCarregadas)
    const r = await b.p.evaluate((base) => {
      const f = window[document.querySelector('script[data-before-send]').dataset.beforeSend]
      const passa = (url, referrer = '') => f('event', { url: base + url, referrer })
      return {
        privadas: ['/galeria/x', '/en/gallery/x/view', '/e/x', '/p/x', '/casamento/x', '/admin'].filter((u) => passa(u)),
        publicas: ['/', '/portfolio', '/en/about', '/eventos'].filter((u) => !passa(u)),
        origem: passa('/sobre', `${base}/galeria/x?k=1`).referrer,
      }
    }, BASE)
    verifica(!r.privadas.length && !r.publicas.length && r.origem === '', JSON.stringify(r))
    await b.ctx.close()
  },

  async 'a página do convidado abre num telemóvel sem AbortSignal.timeout'() {
    const { ctx, p } = await abrir({ antes: () => { delete AbortSignal.timeout } })
    await ctx.route('**/functions/v1/event-*', (r) => r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: r.request().url().includes('gallery')
        ? { coupleName: 'Ana & Tiago', podeDescarregar: true, media: [] }
        : { coupleName: 'Ana & Tiago', eventDate: '2026-08-16', aberto: true, fecha: '2099-01-01', maxFileBytes: 5e8, welcome: null },
    }))
    await p.goto(`${BASE}/e/ana-e-tiago`)
    await p.getByText('Escolher fotografias').waitFor()
    await ctx.close()
  },

  async 'enviar o contacto vazio leva ao primeiro campo em falta'() {
    const { ctx, p } = await abrir()
    await p.goto(`${BASE}/contacto`)
    await p.locator('form button[type=submit]').click()
    verifica(await p.evaluate(() => document.activeElement?.id) === 'contact-name', 'o foco não foi ao nome')
    await p.locator('#erro-name').waitFor()
    await ctx.close()
  },
}

const PAGINAS = [
  '/', '/sobre', '/servicos', '/servicos/casamentos', '/servicos/maternidade', '/servicos/retratos',
  '/servicos/eventos', '/portfolio', '/historias', '/contacto', '/privacidade', '/galeria', '/obrigado',
  '/nao-existe', '/en', '/en/about', '/en/services/weddings', '/en/portfolio', '/en/stories',
  '/en/contact', '/en/privacy', '/en/gallery',
]
for (const width of [360, 768, 1366]) {
  testes[`todas as páginas a ${width}px: sem erros, sem transbordar, um título`] = async () => {
    const { ctx, p, erros, externos } = await abrir({ contexto: { viewport: { width, height: 800 } } })
    const maus = []
    for (const rota of PAGINAS) {
      await p.goto(BASE + rota)
      await p.locator('h1').first().waitFor()
      const r = await p.evaluate(async () => {
        for (let y = 0; y < document.body.scrollHeight; y += 700) {
          scrollTo(0, y)
          await new Promise((ok) => setTimeout(ok, 20))
        }
        const ids = [...document.querySelectorAll('[id]')].map((e) => e.id)
        return {
          transborda: document.documentElement.scrollWidth - innerWidth,
          h1: document.querySelectorAll('h1').length,
          repetidos: ids.filter((id, i) => ids.indexOf(id) !== i),
          semAlt: [...document.images].filter((i) => !i.hasAttribute('alt')).length,
          partidas: [...document.images].filter((i) => i.complete && i.currentSrc && !i.naturalWidth).map((i) => i.currentSrc),
          travessao: /—/.test(document.body.innerText),
          semNome: [...document.querySelectorAll('a,button')].filter((e) => e.offsetParent && !e.closest('[aria-hidden=true]')
            && !(e.getAttribute('aria-label') || e.innerText || e.querySelector('img')?.alt || '').trim()).length,
        }
      })
      if (r.transborda > 0) maus.push(`${rota}: transborda ${r.transborda}px`)
      if (r.h1 !== 1) maus.push(`${rota}: ${r.h1} h1`)
      if (r.repetidos.length) maus.push(`${rota}: ids repetidos ${r.repetidos}`)
      if (r.semAlt) maus.push(`${rota}: ${r.semAlt} imagens sem alt`)
      if (r.partidas.length) maus.push(`${rota}: imagens partidas ${r.partidas}`)
      if (r.travessao) maus.push(`${rota}: tem um travessão no texto`)
      if (r.semNome) maus.push(`${rota}: ${r.semNome} botões ou links sem nome`)
    }
    if (erros.length) maus.push(`erros: ${[...new Set(erros)].join(' | ')}`)
    if (externos.length) maus.push(`pedidos a terceiros: ${[...new Set(externos)].join(' ')}`)
    verifica(!maus.length, maus.join('\n      '))
    await ctx.close()
  }
}

// ── Correr ──────────────────────────────────────────────────────────────────
const fila = Object.entries(testes)
let falhados = 0
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let t = fila.shift(); t; t = fila.shift()) {
    try {
      await t[1]()
      console.log(`  ✓ ${t[0]}`)
    } catch (e) {
      falhados++
      console.log(`  ✗ ${t[0]}\n      ${e.message}`)
    }
  }
}))
await browser.close()
servidor.close()
console.log(`\n${Object.keys(testes).length - falhados} passaram, ${falhados} falharam.`)
process.exit(falhados ? 1 : 0)
