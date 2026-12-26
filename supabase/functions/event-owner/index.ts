// Edge Function: o painel dos noivos.
//
//   { action: 'painel', slug, chave }
//     → tudo o que o painel precisa: o evento, as definições, as contas e
//       todas as fotografias com URLs assinados, incluindo as que estão à
//       espera de aprovação e as escondidas.
//
//   { action: 'estado', slug, chave, ids, status }
//   { action: 'miniatura-url', slug, chave, id }   → PUT para a miniatura
//   { action: 'miniatura-feita', slug, chave, id, key }
//   { action: 'apagar', slug, chave, ids }
//   { action: 'definicoes', slug, chave, ... }
//
// Deploy: supabase functions deploy event-owner --no-verify-jwt
//
// ─────────────────────────────────────────────────────────────────────────────
// Os noivos não têm conta, pela mesma razão que os convidados não têm: obrigar
// duas pessoas a inventar uma palavra-passe para verem as fotografias do
// próprio casamento é trabalho que ninguém quer e um suporte que alguém vai ter
// de dar às onze da noite. O que autoriza é uma chave secreta no link, a mesma
// que autoriza o download em bloco.
//
// A chave nunca aparece do lado dos convidados. O link deles leva só o slug.

import { createClient } from 'jsr:@supabase/supabase-js@2'
import { cors, deleteObjects, json, presign, presignDownload } from '../_shared/r2.ts'
import { grupos, todasAsLinhas } from '../_shared/linhas.ts'

const VER_TTL = 60 * 60 * 4 // 4h: o casal fica a olhar para isto muito tempo

/**
 * A frase de omissão da página dos convidados.
 *
 * É a mesma que está como `default` da coluna, e está escrita nos dois sítios
 * de propósito: a coluna trata dos eventos que se criam, esta constante trata
 * de quem apaga a frase e quer a original de volta. Se um dia mudar, muda nos
 * dois.
 */
const FRASE_DE_OMISSAO =
  'Queremos ver o nosso dia pelos olhos daqueles que mais gostamos! Partilha o teu olhar 🤍'

const admin = () =>
  createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  })

/**
 * Compara duas chaves sem o tempo dizer quantos caracteres batem.
 *
 * Uma comparação normal desiste no primeiro carácter diferente, e o tempo que
 * demora a desistir conta quantos estavam certos. Com pedidos suficientes,
 * descobre-se a chave à letra.
 */
function igual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return json({ error: 'bad_request' }, 400)
  }

  const slug = String(body.slug ?? '').toLowerCase().trim()
  const chave = String(body.chave ?? '')
  if (!slug || !chave) return json({ error: 'sem_chave' }, 401)

  const sb = admin()
  const { data: evento } = await sb
    .from('events')
    .select('*')
    .eq('slug', slug)
    .maybeSingle()

  /*
    A mesma resposta para "não existe" e para "a chave está errada". Distinguir
    as duas dizia a quem anda a tentar que este casamento é real, e a chave
    passava a valer a pena procurar.
  */
  if (!evento || !igual(chave, String(evento.download_token))) {
    return json({ error: 'sem_acesso' }, 401)
  }

  if (body.action === 'painel') {
    const { data: linhas, error } = await todasAsLinhas((de, ate) => sb
      .from('event_media')
      .select('id, kind, storage_key, thumb_key, original_name, content_type, size_bytes, width, height, taken_at, uploaded_by_name, status, deleted_at, created_at')
      .eq('event_id', evento.id)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(de, ate))
    if (error) return json({ error: 'server_error' }, 500)

    const media = await Promise.all(
      (linhas ?? []).map(async (m) => ({
        id: m.id,
        kind: m.kind,
        nome: m.original_name,
        contentType: m.content_type,
        bytes: m.size_bytes,
        width: m.width,
        height: m.height,
        takenAt: m.taken_at,
        autor: m.uploaded_by_name,
        status: m.status,
        // O lixo vem junto, marcado. Vem porque é aqui que ele se vê e se
        // desfaz, e num painel que já tem tudo o resto seria estranho ir buscar
        // isto a outro sítio.
        apagada: Boolean(m.deleted_at),
        createdAt: m.created_at,
        /*
          A miniatura é o que a grelha usa; o grande só é assinado porque a
          fotografia em ecrã inteiro tem de abrir sem uma segunda ida ao
          servidor. São dois URLs por linha e não um, e é de propósito: mostrar
          a grelha com os ficheiros originais fazia o telemóvel do casal
          descarregar gigabytes para ver quadrados de 150 pixels.
        */
        thumbUrl: m.thumb_key ? await presign(m.thumb_key as string, 'GET', VER_TTL) : null,
        url: await presign(m.storage_key as string, 'GET', VER_TTL),
        /*
          Um terceiro endereço do mesmo ficheiro, que o R2 devolve como anexo.

          O botão de guardar do painel era um link para o `url` normal, e um
          link para um endereço sem cabeçalho de anexo não guarda nada: abre a
          fotografia num separador. O ícone prometia uma coisa e fazia outra.
          Com este, o casal guarda como guardam os convidados e os clientes,
          pelo mesmo caminho e com o mesmo nome.
        */
        downloadUrl: await presignDownload(
          m.storage_key as string,
          (m.original_name as string) || `nebula-${m.id}`,
          VER_TTL,
        ),
      })),
    )

    // Quem contribuiu, por nome. Quem não escreveu nome conta como uma pessoa
    // só, o que é falso, mas é menos falso do que contar cada anónimo como uma
    // pessoa diferente e dizer ao casal que teve 80 convidados a participar.
    const vivas = (linhas ?? []).filter((m) => !m.deleted_at)
    const nomes = new Set(vivas.map((m) => (m.uploaded_by_name ?? '').trim()).filter(Boolean))
    const anonimos = vivas.some((m) => !(m.uploaded_by_name ?? '').trim())

    return json({
      evento: {
        slug: evento.slug,
        coupleName: evento.couple_name,
        eventDate: evento.event_date,
        revealAt: evento.reveal_at,
        uploadWindowEndsAt: evento.upload_window_ends_at,
        guestsSeeGallery: evento.guests_see_gallery,
        guestsCanDownload: evento.guests_can_download,
        moderation: evento.moderation,
        welcomeMessage: evento.welcome_message,
        bytesUsed: evento.bytes_used,
        maxTotalBytes: evento.max_total_bytes,
      },
      pessoas: nomes.size + (anonimos ? 1 : 0),
      media,
      expiresIn: VER_TTL,
    })
  }

  const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 2000) : []

  if (body.action === 'estado') {
    const status = String(body.status ?? '')
    if (!['pendente', 'aprovado', 'escondido'].includes(status)) {
      return json({ error: 'estado_invalido' }, 400)
    }
    if (!ids.length) return json({ ok: true })
    // O `event_id` no filtro não é decoração: sem ele, uma lista de ids de
    // outro casamento passava a ser editável com a chave deste.
    for (const grupo of grupos(ids)) {
      const { error } = await sb
        .from('event_media').update({ status }).eq('event_id', evento.id).in('id', grupo)
      if (error) return json({ error: 'server_error' }, 500)
    }
    return json({ ok: true })
  }

  /*
    Apagar manda para o lixo. Não apaga.

    O que está aqui não existe em mais lado nenhum: as fotografias vieram dos
    telemóveis dos convidados, que já as apagaram, e o casamento não se repete.
    Um clique errado numa grelha de trezentos quadrados não pode ser a última
    palavra sobre isso.

    Sair do lixo para sempre é outra acção, noutro sítio, com outro nome.
  */
  if (body.action === 'apagar') {
    if (!ids.length) return json({ ok: true })
    let apagados = 0
    for (const grupo of grupos(ids)) {
      const { data: linhas, error } = await sb
        .from('event_media')
        .update({ deleted_at: new Date().toISOString() })
        .eq('event_id', evento.id)
        .in('id', grupo)
        .is('deleted_at', null)
        .select('id')
      if (error) return json({ error: 'server_error' }, 500)
      apagados += (linhas ?? []).length
    }
    return json({ ok: true, apagados })
  }

  /** Trazer de volta o que foi para o lixo. */
  if (body.action === 'restaurar') {
    if (!ids.length) return json({ ok: true })
    let restaurados = 0
    for (const grupo of grupos(ids)) {
      const { data: linhas, error } = await sb
        .from('event_media')
        .update({ deleted_at: null })
        .eq('event_id', evento.id)
        .in('id', grupo)
        .select('id')
      if (error) return json({ error: 'server_error' }, 500)
      restaurados += (linhas ?? []).length
    }
    return json({ ok: true, restaurados })
  }

  /*
    Apagar mesmo, e só do lixo.

    O `.not('deleted_at', 'is', null)` não é uma formalidade: é o que garante
    que esta acção nunca toca numa fotografia que esteja à vista, mesmo que lhe
    cheguem os ids errados. Para uma fotografia sair daqui tem de ter passado
    antes pelo lixo, o que quer dizer que alguém já tomou essa decisão duas
    vezes, em dois momentos diferentes.
  */
  if (body.action === 'purgar') {
    if (!ids.length) return json({ ok: true })
    let purgados = 0
    for (const grupo of grupos(ids)) {
      const { data: linhas, error: erroLer } = await sb
        .from('event_media')
        .select('id, storage_key, thumb_key')
        .eq('event_id', evento.id)
        .in('id', grupo)
        .not('deleted_at', 'is', null)
      if (erroLer) return json({ error: 'server_error' }, 500)
      if (!linhas?.length) continue

      /*
        Primeiro o ficheiro, depois a linha. Se o R2 falhar, fica uma linha a
        apontar para um ficheiro que ainda existe, e a próxima tentativa apaga os
        dois. Pela ordem contrária ficava um ficheiro pago para sempre sem
        ninguém saber que ele lá está.
      */
      const chaves = linhas.flatMap((l) =>
        [l.storage_key as string, ...(l.thumb_key ? [l.thumb_key as string] : [])],
      )
      // Quem não saiu do R2 fica na base de dados, para se poder tentar outra vez.
      const falhadas = new Set(await deleteObjects(chaves))
      const idas = linhas.filter((l) =>
        !falhadas.has(l.storage_key as string) && !falhadas.has(l.thumb_key as string))
      if (!idas.length) continue

      const { error } = await sb
        .from('event_media').delete().eq('event_id', evento.id)
        .in('id', idas.map((l) => l.id))
      if (error) return json({ error: 'server_error' }, 500)
      purgados += idas.length
    }
    return json({ ok: true, purgados })
  }

  /*
    A miniatura de um vídeo, feita depois do facto.

    Os vídeos que subiram antes de o envio passar a fazer o fotograma ficaram
    sem miniatura, e na grelha são um quadrado com um símbolo e mais nada. O
    casamento não se repete e ninguém vai voltar a carregá-los, por isso a
    miniatura tem de poder ser feita a partir do que está guardado.

    Quem a faz é o browser do painel, que já tem o vídeo à frente e está numa
    rede decente. Aqui só se entrega o sítio onde a pôr, e depois se aponta a
    linha para ela.
  */
  if (body.action === 'miniatura-url') {
    const id = String(body.id ?? '')
    if (!id) return json({ error: 'bad_request' }, 400)
    // A fotografia tem de ser deste casamento. Sem isto, a chave deste evento
    // dava para escrever miniaturas nas linhas de outro.
    const { data: linha } = await sb
      .from('event_media')
      .select('id, kind')
      .eq('id', id).eq('event_id', evento.id)
      .maybeSingle()
    if (!linha) return json({ error: 'nao_encontrado' }, 404)
    if (linha.kind !== 'video') return json({ error: 'nao_e_video' }, 400)

    const key = `eventos/${evento.id}/thumbs/${id}.jpg`
    const url = await presign(key, 'PUT', 60 * 10, { 'content-type': 'image/jpeg' })
    return json({ key, url })
  }

  if (body.action === 'miniatura-feita') {
    const id = String(body.id ?? '')
    const key = String(body.key ?? '')
    // O caminho tem de ser o que esta função emitiu, para este vídeo. É a
    // diferença entre registar a miniatura e apontar a linha para um objecto
    // qualquer do bucket.
    if (!id || key !== `eventos/${evento.id}/thumbs/${id}.jpg`) {
      return json({ error: 'chave_invalida' }, 400)
    }
    const { error } = await sb
      .from('event_media')
      .update({ thumb_key: key })
      .eq('id', id).eq('event_id', evento.id).eq('kind', 'video')
    if (error) return json({ error: 'server_error' }, 500)
    return json({ ok: true })
  }

  if (body.action === 'definicoes') {
    const mudanca: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (typeof body.guestsSeeGallery === 'boolean') mudanca.guests_see_gallery = body.guestsSeeGallery
    if (typeof body.guestsCanDownload === 'boolean') mudanca.guests_can_download = body.guestsCanDownload
    if (typeof body.moderation === 'boolean') mudanca.moderation = body.moderation
    /*
      A frase. Vazia ou nula quer dizer "queremos a de sempre", e não "queremos
      uma página sem frase nenhuma": o convidado que abrisse o link ficava com
      um espaço branco por cima do botão e sem perceber porquê.
    */
    if (body.welcomeMessage === null || typeof body.welcomeMessage === 'string') {
      const escrita = String(body.welcomeMessage ?? '').trim().slice(0, 240)
      mudanca.welcome_message = escrita || FRASE_DE_OMISSAO
    }
    // A hora de revelação e a janela de envios são datas, e uma data inválida
    // vinda do browser fecharia o evento ou revelaria tudo por engano.
    if (body.revealAt === null || typeof body.revealAt === 'string') {
      const v = body.revealAt === null ? null : new Date(String(body.revealAt))
      if (v !== null && Number.isNaN(v.getTime())) return json({ error: 'data_invalida' }, 400)
      mudanca.reveal_at = v === null ? null : v.toISOString()
    }
    const { error } = await sb.from('events').update(mudanca).eq('id', evento.id)
    if (error) return json({ error: 'server_error' }, 500)
    return json({ ok: true })
  }

  return json({ error: 'unknown_action' }, 400)
})
