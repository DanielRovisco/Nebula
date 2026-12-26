// Edge Function: único caminho pelo qual um cliente chega às fotos.
//
// Recebe o código da galeria e uma prova de quem entra, valida no Postgres, e
// só então devolve URLs pré-assinados do R2, de curta duração. O bucket é
// privado, portanto sem passar por aqui não há acesso a ficheiro nenhum — é
// isto que torna a proteção real e não decorativa.
//
// A prova é uma de duas, e a galeria decide qual no painel: a password que o
// cliente escreve, ou o segredo que o link traz nas galerias abertas só com o
// link. Nunca nenhuma: uma galeria sem password e sem segredo não abre.
//
// Deploy:  supabase functions deploy gallery-access --no-verify-jwt
// (--no-verify-jwt porque o cliente é anónimo; a autorização é a password ou o
// segredo do link.)

import { createClient } from 'jsr:@supabase/supabase-js@2'
import { cors, json, presign, presignDownload } from '../_shared/r2.ts'
import { signAccessToken } from '../_shared/token.ts'
import { todasAsLinhas } from '../_shared/linhas.ts'

const SIGNED_URL_TTL = 60 * 60 * 2 // 2 horas

/**
 * O nome com que a cópia leve chega ao computador de quem a descarrega.
 *
 * A extensão vem do formato da cópia e não do original: a cópia de um
 * `casamento.mov` pode ser um MP4 ou um WebM, e um ficheiro com a extensão
 * errada é um ficheiro que o sistema não sabe abrir com dois cliques.
 */
function nomeDaLeve(nome: string, tipo: string | null): string {
  const base = nome.replace(/\.[^.]+$/, '')
  return `leve-${base}.${/webm/i.test(tipo ?? '') ? 'webm' : 'mp4'}`
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  let slug: string, password: string, token: string
  try {
    const body = await req.json()
    slug = String(body.slug ?? '').trim().toLowerCase()
    password = String(body.password ?? '')
    token = String(body.token ?? '')
  } catch {
    return json({ error: 'bad_request' }, 400)
  }
  // Uma das duas, e pelo menos uma. Sem isto, um pedido sem nada chegava à
  // base de dados a perguntar se existe uma galeria com password vazia.
  if (!slug || (!password && !token)) return json({ error: 'missing_fields' }, 400)

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  )

  /*
    O segredo do link tem precedência quando vem.

    As duas funções devolvem as mesmas colunas e aplicam as mesmas regras de
    publicação e de prazo; muda só o que serve de prova. A password nunca é
    tentada com o segredo e vice-versa, para uma galeria com password não poder
    ser aberta por um link inventado nem o contrário.
  */
  const { data: rows, error } = token
    ? await admin.rpc('verify_gallery_open', { p_slug: slug, p_token: token })
    : await admin.rpc('verify_gallery_password', { p_slug: slug, p_password: password })
  if (error) {
    console.error(token ? 'verify_gallery_open' : 'verify_gallery_password', error)
    return json({ error: 'server_error' }, 500)
  }

  const gallery = rows?.[0]
  if (!gallery) {
    // Resposta deliberadamente igual para password errada, galeria inexistente,
    // por publicar, expirada ou bloqueada por tentativas — não damos pistas a
    // quem anda a adivinhar.
    return json({ error: 'invalid_credentials' }, 401)
  }

  // Às mil de cada vez: é o máximo que a API devolve, e sem isto a galeria de um
  // casamento grande acabava na milésima fotografia sem dizer nada.
  const { data: photos, error: photosError } = await todasAsLinhas((de, ate) => admin
    .from('photos')
    .select('id, storage_path, thumb_path, preview_path, preview_type, preview_bytes, file_name, content_type, width, height, size_bytes, sort_order')
    .eq('gallery_id', gallery.id)
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true })
    .range(de, ate))
  if (photosError) {
    console.error('photos', photosError)
    return json({ error: 'server_error' }, 500)
  }

  // Assina tudo de uma vez. Uma galeria publicada mas ainda sem fotos é um
  // estado normal (o cliente recebeu o link antes da entrega) e o cliente já
  // sabe mostrar uma galeria vazia.
  const signed = await Promise.all(
    photos.map(async (p) => ({
      id: p.id,
      fileName: p.file_name,
      contentType: p.content_type,
      width: p.width,
      height: p.height,
      sizeBytes: p.size_bytes,
      url: await presign(p.storage_path, 'GET', SIGNED_URL_TTL),
      /*
        A cópia leve do vídeo, quando existe. É esta que a galeria mostra: o
        original de uma câmara não corre num telemóvel. O original continua a
        ser o que se descarrega, e também a segunda fonte do leitor, para quem
        não souber ler o formato da leve.
      */
      previewUrl: p.preview_path ? await presign(p.preview_path, 'GET', SIGNED_URL_TTL) : null,
      previewType: p.preview_type ?? null,
      previewBytes: p.preview_bytes ?? null,
      /*
        E a cópia leve também como anexo, para o cliente poder escolher entre
        levar a leve ou o original. O nome leva "leve" à frente para não ficarem
        dois ficheiros com o mesmo nome na pasta das transferências.
      */
      previewDownloadUrl: p.preview_path
        ? await presignDownload(p.preview_path, nomeDaLeve(p.file_name, p.preview_type), SIGNED_URL_TTL)
        : null,
      thumbUrl: p.thumb_path ? await presign(p.thumb_path, 'GET', SIGNED_URL_TTL) : null,
      // Segundo URL, do mesmo ficheiro, que o R2 devolve como anexo. Serve o
      // download de uma foto sozinha sem passar por `fetch`, ou seja sem
      // depender do CORS do bucket.
      downloadUrl: await presignDownload(p.storage_path, p.file_name, SIGNED_URL_TTL),
    })),
  )

  // Fotografias que o cliente já marcou. Sem isto os corações apareciam todos
  // vazios a cada visita e a escolha parecia perdida.
  const { data: favoritas } = await todasAsLinhas((de, ate) => admin
    .from('gallery_favorites')
    .select('photo_id')
    .eq('gallery_id', gallery.id)
    .order('photo_id', { ascending: true })
    .range(de, ate))

  // A abertura da galeria fica registada. Se falhar, não é motivo para negar
  // o acesso a quem acertou na password.
  admin
    .from('gallery_events')
    .insert({ gallery_id: gallery.id, kind: 'open' })
    .then(({ error }) => error && console.error('log open', error))

  // A capa é uma das fotos da galeria: reaproveita-se o URL já assinado em vez
  // de assinar duas vezes o mesmo objeto.
  const cover = gallery.cover_photo_id
    ? signed.find((p) => p.id === gallery.cover_photo_id)
    : undefined

  return json({
    gallery: {
      id: gallery.id,
      slug: gallery.slug,
      title: gallery.title,
      clientName: gallery.client_name,
      message: gallery.message,
      downloadEnabled: gallery.download_enabled,
      coverTitle: gallery.cover_title,
      coverFont: gallery.cover_font ?? 'serif',
      logoVariant: gallery.logo_variant ?? 'white',
      // Sem capa escolhida, a primeira foto serve — uma galeria nunca abre num
      // ecrã vazio.
      /*
        A capa dá a cópia leve quando a há.

        Uma capa em vídeo toca em ciclo e é a primeira coisa que o cliente vê.
        Com o original, isso é meio gigabyte a descarregar antes de se ver a
        galeria, e num telemóvel não arranca.
      */
      coverUrl: cover?.previewUrl ?? cover?.url ?? signed[0]?.previewUrl ?? signed[0]?.url ?? null,
      // Uma capa em vídeo é reproduzida em ciclo; uma imagem é uma imagem.
      coverIsVideo: Boolean((cover ?? signed[0])?.contentType?.startsWith('video/')),
      // Quando a galeria fecha. Null = sem prazo.
      expiresAt: gallery.expires_at ?? null,
    },
    favorites: favoritas.map((f) => f.photo_id as string),
    expiresIn: SIGNED_URL_TTL,
    // Comprovativo para o cliente poder registar downloads. Sozinho não abre
    // ficheiro nenhum.
    logToken: await signAccessToken(gallery.id, SIGNED_URL_TTL),
    photos: signed,
  })
})
