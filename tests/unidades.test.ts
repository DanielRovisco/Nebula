/*
  As peças que se testam sem browser: `npm run test:unidades`.
*/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dataDaFotografia } from '../src/lib/gallery/exif.ts'
import { nomeLivre } from '../src/lib/gallery/helpers.ts'
import { grupos, todasAsLinhas } from '../src/lib/linhas.ts'
import { linhasJustificadas } from '../src/lib/linhasJustificadas.ts'
import { tipoDe } from '../src/lib/evento/fila.ts'

const tabela = (n: number) => Array.from({ length: n }, (_, i) => i)
/** Uma API que corta às mil, como a do Supabase. */
const api = (linhas: number[]) => async (de: number, ate: number) => ({
  data: linhas.slice(de, Math.min(ate + 1, de + 1000)),
  error: null,
})

test('lê todas as linhas, mesmo nas contas certas', async () => {
  for (const n of [0, 1, 999, 1000, 1001, 2000, 2503]) {
    assert.deepEqual(await todasAsLinhas(api(tabela(n))), tabela(n), `com ${n} linhas`)
  }
})

test('um erro a meio não passa por lista curta', async () => {
  await assert.rejects(
    todasAsLinhas(async (de) =>
      de === 0 ? { data: tabela(1000), error: null } : { data: null, error: { message: 'caiu' } }),
    /caiu/,
  )
})

test('os grupos não perdem nem repetem', () => {
  assert.deepEqual(grupos(tabela(401)).map((g) => g.length), [150, 150, 101])
  assert.deepEqual(grupos(tabela(401)).flat(), tabela(401))
  assert.deepEqual(grupos([]), [])
})

/** Um JPEG com os segmentos pedidos, só cabeçalhos. */
function jpeg(...segmentos: Uint8Array[]) {
  const partes = segmentos.map((s) => {
    const c = new Uint8Array(4 + s.length)
    c.set([0xff, 0xe1, (s.length + 2) >> 8, (s.length + 2) & 255])
    c.set(s, 4)
    return c
  })
  return new File([new Uint8Array([0xff, 0xd8]), ...partes, new Uint8Array(16)], 'a.jpg', {
    type: 'image/jpeg',
  })
}
const texto = (s: string) => new TextEncoder().encode(s)
function exif(data: string) {
  const b = new Uint8Array(6 + 8 + 2 + 12 + 4 + 20)
  const v = new DataView(b.buffer)
  b.set(texto('Exif\0\0'))
  const t = 6
  v.setUint16(t, 0x4949)
  v.setUint16(t + 2, 42, true)
  v.setUint32(t + 4, 8, true)
  v.setUint16(t + 8, 1, true)
  v.setUint16(t + 10, 0x0132, true)
  v.setUint16(t + 12, 2, true)
  v.setUint32(t + 14, 20, true)
  v.setUint32(t + 18, 26, true)
  b.set(texto(data), t + 26)
  return b
}

test('a data da fotografia lê-se, com ou sem XMP à frente', async () => {
  const esperado = new Date(2026, 7, 16, 14, 32, 5).toISOString()
  const xmp = texto('http://ns.adobe.com/xap/1.0/\0<x/>')
  assert.equal(await dataDaFotografia(jpeg(exif('2026:08:16 14:32:05'))), esperado)
  assert.equal(await dataDaFotografia(jpeg(xmp, exif('2026:08:16 14:32:05'))), esperado)
  assert.equal(await dataDaFotografia(jpeg(xmp)), null)
})

test('um nome repetido ganha uma letra, e nunca a mesma duas vezes', () => {
  const ocupados = new Set(['a.jpg'])
  const um = nomeLivre('A.jpg', ocupados)
  assert.ok(!ocupados.has(um.toLowerCase()))
  ocupados.add(um.toLowerCase())
  assert.ok(!ocupados.has(nomeLivre('A.jpg', ocupados).toLowerCase()))
})

test('um ficheiro sem tipo é reconhecido pelo nome', () => {
  assert.equal(tipoDe({ name: 'IMG_1.HEIC', type: '' }), 'image/heic')
  assert.equal(tipoDe({ name: 'festa.mov', type: '' }), 'video/quicktime')
  assert.equal(tipoDe({ name: 'a.jpg', type: 'image/png' }), 'image/png')
  assert.equal(tipoDe({ name: 'contrato', type: '' }), 'application/octet-stream')
})

test('as linhas da galeria levam todas as fotografias, uma vez cada', () => {
  const fotos = tabela(37).map((i) => ({
    id: String(i), width: i % 3 ? 3000 : 2000, height: i % 3 ? 2000 : 3000,
  }))
  const ids = linhasJustificadas(fotos as never, 900, 230, 12).flat().map((m) => m.id)
  assert.deepEqual(ids, fotos.map((f) => f.id))
})
