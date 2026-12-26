import { DEMO, anonKey, functionsUrl, supabase } from './config'
import { fotogramaDeVideo } from '../fotograma'
import { DEBITO_QUE_JA_CHEGA, sabeConverter, versaoLeveDeVideo } from '../versaoLeve'
import { dataDaFotografia } from './exif'
import { demoApi } from './demo'
import { grupos, todasAsLinhas } from '../linhas'
import type { Espaco, Gallery, GalleryAccess, GalleryEvent, GalleryPatch, NewGallery, Photo } from './types'

export const THUMB_EDGE = 640
export const THUMB_QUALITY = 0.78

/** Lado maior a que as fotos são reduzidas quando a redução está ligada. */
export const DELIVERY_EDGE = 3000
export const DELIVERY_QUALITY = 0.88

interface Resized {
  blob: Blob
  width: number
  height: number
  /** Dimensões do ficheiro original, antes de qualquer redução. */
  originalWidth: number
  originalHeight: number
  /** Só nos vídeos: quanto tempo dura. Nas fotografias fica por preencher. */
  segundos?: number | null
}

/**
 * Reduz uma imagem no browser. Serve para dois fins: a miniatura da grelha e,
 * opcionalmente, a própria foto de entrega — um JPEG de 3000px no lado maior
 * ocupa 3 a 5 vezes menos do que o original da máquina, sem diferença visível
 * numa galeria de cliente, e é o que faz 10 GB chegarem para uma temporada.
 */
export async function resize(
  file: File,
  maxEdge: number,
  mime: string,
  quality: number,
): Promise<Resized> {
  const bitmap = await createImageBitmap(file)
  const { width: ow, height: oh } = bitmap
  const scale = Math.min(1, maxEdge / Math.max(ow, oh))
  const w = Math.round(ow * scale)
  const h = Math.round(oh * scale)

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, w, h)
  bitmap.close()

  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, mime, quality))
  if (!blob) throw new Error('Não foi possível processar a imagem.')
  return { blob, width: w, height: h, originalWidth: ow, originalHeight: oh }
}

/** Chama uma Edge Function com o token da sessão do admin. */
export async function callAdmin<T>(body: Record<string, unknown>): Promise<T> {
  const { data } = await supabase().auth.getSession()
  const token = data.session?.access_token
  if (!token) throw new Error('Sessão expirada. Volta a entrar.')

  const res = await fetch(functionsUrl('admin-storage'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      apikey: anonKey(),
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error === 'unauthorized' ? 'Sessão expirada. Volta a entrar.' : 'Falha no storage.')
  }
  return res.json()
}

/**
 * Apaga ficheiros do R2, e queixa-se se algum ficar.
 *
 * A função devolve os que não conseguiu apagar e ninguém lia a resposta: a linha
 * saía da base de dados na mesma e o ficheiro ficava lá, pago e sem nada que
 * dissesse que existia. Parando aqui, as linhas ficam e tenta-se outra vez.
 */
async function apagarDoR2(chaves: string[]) {
  for (const grupo of grupos(chaves, 500)) {
    const { failed } = await callAdmin<{ failed?: string[] }>({ action: 'delete', keys: grupo })
    if (failed?.length) {
      throw new Error(
        `Não consegui apagar ${failed.length === 1 ? 'um ficheiro' : `${failed.length} ficheiros`} do armazenamento. Tenta outra vez.`,
      )
    }
  }
}

/** Envia um blob para o R2 usando um PUT pré-assinado. */
export async function putToR2(url: string, blob: Blob, contentType: string) {
  /*
    Três tentativas. O endereço assinado serve para todas, e escrever duas vezes
    no mesmo sítio dá o mesmo ficheiro. Uma falha de rede passageira numa leva de
    centenas é quase certa, e não pode custar uma fotografia.
  */
  for (let tentativa = 0; ; tentativa++) {
    let porque: string
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': contentType },
        body: blob,
      })
      if (res.ok) return
      porque = `O upload falhou (${res.status}).`
      if (res.status < 500) throw new Error(porque)
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
      porque = 'O upload falhou por falta de rede.'
    }
    if (tentativa >= 2) throw new Error(porque)
    await new Promise((r) => setTimeout(r, 1000 * 2 ** tentativa))
  }
}

/**
 * Miniatura de um vídeo, pelo mesmo caminho que as galerias de convidados.
 *
 * Tinha aqui uma cópia própria, mais antiga e sem os cuidados que um Safari de
 * telemóvel exige: sem `muted` e `playsinline` postos também como atributo, e
 * sem um `play()` a seguir aos metadados, um iOS não descodifica fotograma
 * nenhum. A miniatura falhava em silêncio — o `catch` de quem chama engole-a —
 * e o vídeo ficava na galeria sem imagem, que é o estado que faz a grelha
 * puxar o ficheiro inteiro para não mostrar nada.
 *
 * Uma cópia do mesmo cuidado em dois sítios é uma cópia que fica para trás.
 */
async function videoThumb(file: File): Promise<Resized> {
  const endereco = URL.createObjectURL(file)
  try {
    const r = await fotogramaDeVideo(endereco, {
      lado: THUMB_EDGE,
      tipo: 'image/webp',
      qualidade: THUMB_QUALITY,
    })
    if (!r.ok) throw new Error(`Não foi possível tirar um fotograma ao vídeo (${r.porque}).`)
    return {
      blob: r.imagem,
      width: r.largura,
      height: r.altura,
      originalWidth: r.larguraOriginal,
      originalHeight: r.alturaOriginal,
      segundos: r.segundos,
    }
  } finally {
    URL.revokeObjectURL(endereco)
  }
}

const rowToGallery = (r: Record<string, unknown>): Gallery => ({
  id: r.id as string,
  slug: r.slug as string,
  title: r.title as string,
  clientName: (r.client_name as string) ?? null,
  message: (r.message as string) ?? null,
  coverPath: (r.cover_path as string) ?? null,
  coverPhotoId: (r.cover_photo_id as string) ?? null,
  coverTitle: (r.cover_title as string) ?? null,
  coverFont: ((r.cover_font as string) ?? 'serif') as Gallery['coverFont'],
  logoVariant: ((r.logo_variant as string) ?? 'white') as Gallery['logoVariant'],
  published: Boolean(r.published),
  downloadEnabled: Boolean(r.download_enabled),
  lockAttempts: r.lock_attempts === undefined ? true : Boolean(r.lock_attempts),
  expiresAt: (r.expires_at as string) ?? null,
  ordem: ((r.ordem as string) ?? 'data') as Gallery['ordem'],
  openToken: (r.open_token as string) ?? null,
  createdAt: r.created_at as string,
})

const rowToPhoto = (r: Record<string, unknown>): Photo => ({
  takenAt: (r.taken_at as string) ?? null,
  id: r.id as string,
  galleryId: r.gallery_id as string,
  storagePath: r.storage_path as string,
  thumbPath: (r.thumb_path as string) ?? null,
  fileName: r.file_name as string,
  contentType: (r.content_type as string) ?? null,
  width: (r.width as number) ?? null,
  height: (r.height as number) ?? null,
  sizeBytes: (r.size_bytes as number) ?? null,
  durationSeconds: r.duration_seconds === null || r.duration_seconds === undefined
    ? null
    : Number(r.duration_seconds),
  previewPath: (r.preview_path as string) ?? null,
  previewType: (r.preview_type as string) ?? null,
  previewBytes: (r.preview_bytes as number) ?? null,
  originalName: (r.original_name as string) ?? null,
  sortOrder: (r.sort_order as number) ?? 0,
})

/** O que aconteceu à cópia leve de um vídeo ao prepará-lo. */
export type EstadoLeve =
  | 'feita'
  /** O original já é leve o suficiente; converter não dava nada. */
  | 'nao_precisa'
  /** Este browser não tem as peças para converter. */
  | 'browser_nao_sabe'
  /** Não se conseguiu trazer o original. Quase sempre é o CORS do bucket. */
  | 'nao_trouxe'
  /** Trouxe-se, mas a conversão não deu nada de útil. */
  | 'nao_converteu'
  /** Nem se chegou a tentar: a imagem falhou primeiro. */
  | 'sem_imagem'
  | 'falhou'

/** Um ficheiro que não chegou a subir, e porquê. */
export interface Falhado {
  ficheiro: File
  porque: string
}

export interface ResultadoPreparar {
  imagem: 'feita' | 'sem_video' | 'sem_fotograma' | 'falhou'
  leve: EstadoLeve
}

const realApi = {
  async signIn(email: string, password: string) {
    const { data, error } = await supabase().auth.signInWithPassword({ email, password })
    if (error) throw new Error('Credenciais inválidas.')
    return { email: data.user?.email ?? email }
  },

  async signOut() {
    await supabase().auth.signOut()
  },

  async currentUser() {
    const { data } = await supabase().auth.getSession()
    return data.session ? { email: data.session.user.email ?? '' } : null
  },

  async listGalleries(): Promise<Gallery[]> {
    const sb = supabase()
    const { data, error } = await sb
      .from('galleries_admin')
      .select('*')
      .order('created_at', { ascending: false })
    if (error) throw new Error(error.message)

    // Contadas pela base de dados: trazer as linhas para as contar aqui parava
    // nas mil, que é o que a API devolve de cada vez.
    const { data: counts } = await sb.from('fotos_por_galeria').select('gallery_id, quantas')
    const tally = new Map(
      (counts ?? []).map((r) => [r.gallery_id as string, r.quantas as number]),
    )

    return (data ?? []).map((r) => ({
      ...rowToGallery(r),
      photoCount: tally.get(r.id as string) ?? 0,
    }))
  },

  async getGallery(id: string): Promise<{ gallery: Gallery; photos: Photo[] }> {
    const sb = supabase()
    const [g, p] = await Promise.all([
      sb.from('galleries_admin').select('*').eq('id', id).single(),
      todasAsLinhas<Record<string, unknown>>((de, ate) =>
        sb.from('photos').select('*').eq('gallery_id', id)
          .order('sort_order').order('id').range(de, ate)),
    ])
    if (g.error) throw new Error(g.error.message)
    return { gallery: rowToGallery(g.data), photos: p.map(rowToPhoto) }
  },

  async createGallery(input: NewGallery): Promise<Gallery> {
    const sb = supabase()
    // password_hash é NOT NULL: entra um valor de arranque e é imediatamente
    // substituído pelo hash bcrypt calculado no servidor.
    const { data, error } = await sb
      .from('galleries')
      .insert({
        slug: input.slug,
        title: input.title,
        client_name: input.clientName || null,
        message: input.message || null,
        password_hash: 'pending',
        published: input.published ?? false,
        download_enabled: input.downloadEnabled ?? true,
        lock_attempts: input.lockAttempts ?? true,
        expires_at: input.expiresAt ?? null,
        cover_title: input.coverTitle ?? null,
        cover_font: input.coverFont ?? 'serif',
        logo_variant: input.logoVariant ?? 'white',
      })
      .select()
      .single()
    if (error) {
      throw new Error(
        error.code === '23505' ? 'Já existe uma galeria com esse código.' : error.message,
      )
    }
    const { error: pwError } = await sb.rpc('set_gallery_password', {
      gallery_id: data.id,
      new_password: input.password,
    })
    if (pwError) {
      // Sem password utilizável a galeria não serve para nada e ficaria com um
      // hash inválido — melhor não deixar lixo para trás.
      await sb.from('galleries').delete().eq('id', data.id)
      throw new Error('Não foi possível definir a password.')
    }
    return rowToGallery(data)
  },

  async updateGallery(id: string, patch: GalleryPatch): Promise<Gallery> {
    const sb = supabase()
    const update: Record<string, unknown> = {}
    if (patch.slug !== undefined) update.slug = patch.slug
    if (patch.title !== undefined) update.title = patch.title
    if (patch.clientName !== undefined) update.client_name = patch.clientName || null
    if (patch.message !== undefined) update.message = patch.message || null
    if (patch.published !== undefined) update.published = patch.published
    if (patch.downloadEnabled !== undefined) update.download_enabled = patch.downloadEnabled
    if (patch.lockAttempts !== undefined) update.lock_attempts = patch.lockAttempts
    if (patch.expiresAt !== undefined) update.expires_at = patch.expiresAt
    if (patch.coverPhotoId !== undefined) update.cover_photo_id = patch.coverPhotoId
    if (patch.coverTitle !== undefined) update.cover_title = patch.coverTitle || null
    if (patch.coverFont !== undefined) update.cover_font = patch.coverFont
    if (patch.logoVariant !== undefined) update.logo_variant = patch.logoVariant

    if (Object.keys(update).length) {
      const { error } = await sb.from('galleries').update(update).eq('id', id)
      if (error) {
        throw new Error(
          error.code === '23505' ? 'Já existe uma galeria com esse código.' : error.message,
        )
      }
    }
    if (patch.password) {
      const { error } = await sb.rpc('set_gallery_password', {
        gallery_id: id,
        new_password: patch.password,
      })
      if (error) throw new Error('Não foi possível alterar a password.')
    }
    const { data, error } = await sb.from('galleries_admin').select('*').eq('id', id).single()
    if (error) throw new Error(error.message)
    return rowToGallery(data)
  },

  async deleteGallery(id: string) {
    const sb = supabase()
    // Apagar os ficheiros primeiro: a linha some por cascade e depois já não
    // saberíamos que caminhos limpar, deixando o storage a pagar por lixo.
    // A cópia leve dos vídeos conta: esquecê-la deixava no bucket um ficheiro
    // por galeria apagada, pago e invisível.
    const photos = await todasAsLinhas((de, ate) => sb
      .from('photos')
      .select('storage_path, thumb_path, preview_path')
      .eq('gallery_id', id)
      .order('id')
      .range(de, ate))
    await apagarDoR2(photos.flatMap((p) =>
      [p.storage_path, p.thumb_path, p.preview_path].filter(Boolean) as string[],
    ))
    const { error } = await sb.from('galleries').delete().eq('id', id)
    if (error) throw new Error(error.message)
  },

  /**
   * Carrega ficheiros, um a um, e devolve os que não subiram.
   *
   * Um ficheiro que falha não leva os outros atrás. Antes o primeiro erro parava
   * a leva inteira, e numa de seiscentas fotografias ficava-se sem saber quais
   * tinham entrado.
   */
  async uploadPhotos(
    galleryId: string,
    files: File[],
    onProgress: (done: number) => void,
    options: {
      maxEdge?: number | null
      /*
        Vai dizendo em que parte vai a conversão de cada vídeo. Sem isto, quem
        carrega um vídeo de cinco minutos fica cinco minutos a olhar para uma
        barra parada, e conclui, com razão, que aquilo bloqueou.
      */
      aoConverter?: (nome: string, fraccao: number) => void
    } = {},
  ): Promise<Falhado[]> {
    const sb = supabase()
    const falhados: Falhado[] = []
    const { data: existing } = await sb
      .from('photos')
      .select('sort_order')
      .eq('gallery_id', galleryId)
      .order('sort_order', { ascending: false })
      .limit(1)
    let order = ((existing?.[0]?.sort_order as number) ?? -1) + 1
    let done = 0

    for (const file of files) try {
      const video = file.type.startsWith('video/')

      // Lido do ficheiro original, antes de qualquer redução: o canvas por onde
      // a redução passa não leva metadados nenhuns.
      const takenAt = await dataDaFotografia(file)

      // A foto de entrega: reduzida se pedido, senão o ficheiro tal e qual.
      // Vídeos sobem sempre intactos — recodificar vídeo no browser não é
      // viável, e reduzir um vídeo não é coisa que se faça sem o dono ver.
      let payload: Blob = file
      let contentType = file.type || (video ? 'video/mp4' : 'image/jpeg')
      let width: number | null = null
      let height: number | null = null

      if (options.maxEdge && !video) {
        try {
          const r = await resize(file, options.maxEdge, 'image/jpeg', DELIVERY_QUALITY)
          // Só vale a pena se realmente encolher — um ficheiro já pequeno pode
          // até crescer ao ser recomprimido.
          if (r.blob.size < file.size) {
            payload = r.blob
            contentType = 'image/jpeg'
            width = r.width
            height = r.height
          } else {
            width = r.originalWidth
            height = r.originalHeight
          }
        } catch {
          // Formato que o browser não sabe descodificar: sobe o original.
        }
      }

      const full = await callAdmin<{ key: string; url: string }>({
        action: 'upload-url',
        galleryId,
        fileName: file.name,
        contentType,
        kind: 'full',
      })
      await putToR2(full.url, payload, contentType)

      /*
        A cópia leve, feita aqui no browser antes de a linha entrar.

        Só para vídeos, e só quando vale a pena: um ficheiro que já esteja
        abaixo do que um telemóvel aguenta não ganha nada em ser convertido, e
        converter é lento — o vídeo é lido ao ritmo a que toca.
      */
      let preview: { key: string; tipo: string; bytes: number } | null = null
      let storedThumb: string | null = null
      let segundos: number | null = null
      try {
        const thumb = video
          ? await videoThumb(file)
          : await resize(file, THUMB_EDGE, 'image/webp', THUMB_QUALITY)
        segundos = thumb.segundos ?? null
        if (width === null) {
          width = thumb.originalWidth
          height = thumb.originalHeight
        }
        const t = await callAdmin<{ key: string; url: string }>({
          action: 'upload-url',
          galleryId,
          fileName: file.name,
          contentType: 'image/webp',
          kind: 'thumb',
        })
        await putToR2(t.url, thumb.blob, 'image/webp')
        storedThumb = t.key
      } catch {
        // Sem miniatura a galeria ainda funciona (usa a foto inteira), por isso
        // uma falha aqui não deve abortar o upload.
      }

      const debitoOriginal = segundos ? (payload.size * 8) / segundos : null
      if (video && sabeConverter() && (debitoOriginal === null || debitoOriginal > DEBITO_QUE_JA_CHEGA)) {
        try {
          const leve = await versaoLeveDeVideo(file, (f) =>
            options.aoConverter?.(file.name, f))
          if (leve) {
            const alvo = await callAdmin<{ key: string; url: string }>({
              action: 'upload-url',
              galleryId,
              fileName: `leve-${file.name}`,
              contentType: leve.tipo,
              kind: 'full',
            })
            await putToR2(alvo.url, leve.blob, leve.tipo)
            preview = { key: alvo.key, tipo: leve.tipo, bytes: leve.blob.size }
            if (segundos === null) segundos = leve.segundos
          }
        } catch {
          // Sem cópia leve a galeria mostra o original, como sempre fez.
        }
      }

      const { error } = await sb.from('photos').insert({
        gallery_id: galleryId,
        storage_path: full.key,
        thumb_path: storedThumb,
        preview_path: preview?.key ?? null,
        preview_type: preview?.tipo ?? null,
        preview_bytes: preview?.bytes ?? null,
        // O nome tal como ele chega, para o "repor" ter por onde voltar.
        original_name: file.name,
        file_name: file.name,
        content_type: contentType,
        width,
        height,
        size_bytes: payload.size,
        duration_seconds: segundos,
        taken_at: takenAt,
        sort_order: order++,
      })
      if (error) {
        // A linha não entrou: os objetos já no R2 ficariam órfãos a ocupar
        // espaço que ninguém consegue ver nem apagar pela interface.
        await callAdmin({
          action: 'delete',
          keys: [full.key, storedThumb, preview?.key].filter(Boolean) as string[],
        }).catch(() => {})
        throw new Error(error.message)
      }
      onProgress(++done)
    } catch (e) {
      // Sem sessão falham todos: não vale a pena descobri-lo ficheiro a ficheiro.
      if ((e as Error).message.startsWith('Sessão expirada')) throw e
      falhados.push({ ficheiro: file, porque: (e as Error).message })
      onProgress(++done)
    }
    return falhados
  },

  /**
   * Faz a miniatura de um vídeo que ficou sem ela.
   *
   * Os vídeos carregados antes de a feitura do fotograma ser endurecida podem
   * ter ficado sem miniatura — a falha é engolida de propósito, para não deitar
   * abaixo um upload de 400 MB por causa de uma imagem de 40 kB. O preço
   * aparece depois, na galeria: um vídeo sem miniatura é um quadrado vazio.
   *
   * Corre aqui, no browser de quem edita, que está num portátil com rede a
   * sério. Devolve o motivo quando não dá, em vez de um falso calado.
   */
  async gerarMiniaturaDeVideo(
    photo: Photo,
    aoConverter?: (fraccao: number) => void,
  ): Promise<ResultadoPreparar> {
    try {
      const [url] = await this.readUrls([photo.storagePath])
      if (!url) return { imagem: 'falhou', leve: 'falhou' }
      const r = await fotogramaDeVideo(url, {
        lado: THUMB_EDGE,
        cruzado: true,
        tipo: 'image/webp',
        qualidade: THUMB_QUALITY,
        tempoMax: 20000,
      })
      if (!r.ok) return { imagem: r.porque, leve: 'sem_imagem' }

      const t = await callAdmin<{ key: string; url: string }>({
        action: 'upload-url',
        galleryId: photo.galleryId,
        fileName: photo.fileName,
        contentType: 'image/webp',
        kind: 'thumb',
      })
      await putToR2(t.url, r.imagem, 'image/webp')

      /*
        E a cópia leve, pelo mesmo caminho.

        Aqui o vídeo vem da rede e não do disco, por isso é mais lento do que no
        upload — mas é uma vez por vídeo, no portátil de quem edita, e evita ter
        de voltar a carregar o ficheiro todo só para ter uma versão que corra
        num telemóvel.
      */
      /*
        E a cópia leve.

        Cada passo diz o que lhe aconteceu, e não é por preciosismo: antes isto
        era um `try` mudo à volta de tudo, e uma falha a trazer o ficheiro
        deixava o vídeo sem cópia leve enquanto o botão dizia que tinha
        corrido bem. Quem carregasse ficava convencido de que estava tratado.
      */
      let preview: { key: string; tipo: string; bytes: number } | null = null
      let leve: EstadoLeve = 'falhou'
      const debito = photo.sizeBytes && r.segundos
        ? (photo.sizeBytes * 8) / r.segundos
        : null

      if (!sabeConverter()) {
        leve = 'browser_nao_sabe'
      } else if (debito !== null && debito <= DEBITO_QUE_JA_CHEGA) {
        leve = 'nao_precisa'
      } else {
        try {
          const fonte = await fetch(url, { cache: 'no-store' })
          if (!fonte.ok) {
            leve = 'nao_trouxe'
          } else {
            const feita = await versaoLeveDeVideo(await fonte.blob(), aoConverter)
            if (!feita) {
              leve = 'nao_converteu'
            } else {
              const alvo = await callAdmin<{ key: string; url: string }>({
                action: 'upload-url',
                galleryId: photo.galleryId,
                fileName: `leve-${photo.fileName}`,
                contentType: feita.tipo,
                kind: 'full',
              })
              await putToR2(alvo.url, feita.blob, feita.tipo)
              preview = { key: alvo.key, tipo: feita.tipo, bytes: feita.blob.size }
              leve = 'feita'
            }
          }
        } catch {
          // Um `fetch` barrado pelo CORS chega aqui como um erro sem nada
          // dentro: o browser recusa-se a dizer o que correu mal.
          leve = 'nao_trouxe'
        }
      }

      const { error } = await supabase()
        .from('photos')
        .update({
          thumb_path: t.key,
          duration_seconds: r.segundos,
          ...(preview
            ? {
                preview_path: preview.key,
                preview_type: preview.tipo,
                preview_bytes: preview.bytes,
              }
            : {}),
        })
        .eq('id', photo.id)
      if (error) {
        // Nada ficou a apontar para o que se acabou de subir.
        await apagarDoR2([t.key, preview?.key].filter(Boolean) as string[]).catch(() => {})
        return { imagem: 'falhou', leve }
      }
      // As versões que estas substituem já não são de ninguém.
      await apagarDoR2(
        [photo.thumbPath, preview ? photo.previewPath : null].filter(Boolean) as string[],
      ).catch(() => {})
      return { imagem: 'feita', leve }
    } catch {
      return { imagem: 'falhou', leve: 'falhou' }
    }
  },

  /**
   * Apaga várias fotografias de uma vez.
   *
   * Em grupos de 150, e não tudo num pedido só: cada fotografia pode ter três
   * ficheiros no armazenamento (o original, a miniatura e a cópia leve), e um
   * pedido com os de uma galeria inteira era um corpo enorme entregue a uma
   * função que tem de os apagar um a um.
   *
   * O armazenamento primeiro e a base de dados depois. Se o armazenamento
   * falhar, as linhas ficam e vê-se o que aconteceu; ao contrário, ficavam
   * ficheiros no R2 sem nada que diga que existem, a ocupar espaço para sempre.
   */
  async apagarFotos(ids: string[]) {
    if (!ids.length) return
    const sb = supabase()
    const GRUPO = 150
    for (let i = 0; i < ids.length; i += GRUPO) {
      const grupo = ids.slice(i, i + GRUPO)
      const { data } = await sb
        .from('photos')
        .select('storage_path, thumb_path, preview_path')
        .in('id', grupo)
      const keys = (data ?? [])
        .flatMap((r) => [r.storage_path, r.thumb_path, r.preview_path])
        .filter(Boolean) as string[]
      await apagarDoR2(keys)
      const { error } = await sb.from('photos').delete().in('id', grupo)
      if (error) throw new Error(error.message)
    }
  },

  async deletePhoto(photoId: string) {
    const sb = supabase()
    const { data } = await sb
      .from('photos')
      .select('storage_path, thumb_path, preview_path')
      .eq('id', photoId)
      .single()
    if (data) {
      const paths = [data.storage_path, data.thumb_path, data.preview_path]
        .filter(Boolean) as string[]
      await apagarDoR2(paths)
    }
    const { error } = await sb.from('photos').delete().eq('id', photoId)
    if (error) throw new Error(error.message)
  },

  /**
   * Arruma a galeria: ordena pela hora a que cada fotografia foi tirada e
   * renomeia tudo para Nebula1, Nebula2, Nebula3.
   *
   * Corre no momento de publicar e no de copiar o link, que são o mesmo
   * momento, e também no botão do painel para quem quiser ver o resultado antes
   * de entregar. Devolve quantas fotografias foram arrumadas.
   *
   * O trabalho é todo feito numa chamada só à base de dados, e não aqui a
   * correr a lista: numa galeria de trezentas fotografias isto eram trezentos
   * pedidos, e um separador fechado a meio deixava metade da galeria renomeada
   * e a outra metade não.
   */
  async arrumarGaleria(galleryId: string): Promise<number> {
    const { data, error } = await supabase().rpc('arrumar_galeria', { p_gallery: galleryId })
    if (error) throw new Error(error.message)
    return (data as number) ?? 0
  },

  /**
   * O caminho de volta: ordem do upload e os nomes que vieram da máquina.
   *
   * Arrumar não pode ser uma porta de sentido único. Ninguém se lembra de que a
   * Nebula7 era a DSC_4821.JPG, e uma decisão que não se desfaz é uma decisão
   * que se toma com medo.
   */
  async reporGaleria(galleryId: string): Promise<number> {
    const { data, error } = await supabase().rpc('repor_galeria', { p_gallery: galleryId })
    if (error) throw new Error(error.message)
    return (data as number) ?? 0
  },

  async reorderPhotos(galleryId: string, orderedIds: string[]) {
    const { error } = await supabase()
      .rpc('ordenar_fotos', { p_gallery: galleryId, p_ids: orderedIds })
    if (error) throw new Error('A ordem não ficou guardada. Tenta outra vez.')
  },

  async listEvents(galleryId: string, limit = 60): Promise<GalleryEvent[]> {
    const { data, error } = await supabase()
      .from('gallery_events')
      .select('id, kind, file_name, at')
      .eq('gallery_id', galleryId)
      .order('at', { ascending: false })
      .limit(limit)
    if (error) throw new Error(error.message)
    return (data ?? []).map((r) => ({
      id: r.id as number,
      kind: r.kind as GalleryEvent['kind'],
      fileName: (r.file_name as string) ?? null,
      at: r.at as string,
    }))
  },

  /**
   * Bytes realmente ocupados no R2, somando os dois buckets.
   *
   * Perguntado ao R2 e não somado da base de dados. A soma da coluna
   * `size_bytes` fica sempre abaixo da verdade por três motivos: não conta as
   * miniaturas, que são um segundo ficheiro por fotografia; não conta o bucket
   * público das imagens do site, que vive noutra tabela; e não conta o que
   * sobra de um upload que falhou a meio e deixou o objeto sem linha na base
   * de dados. Um número que engana por baixo sobre espaço disponível é pior do
   * que nenhum, porque só se descobre que estava errado quando o upload falha.
   *
   * Se a função não responder, volta-se à soma antiga em vez de não mostrar
   * nada: o espaço é informação secundária no painel e uma estimativa por
   * baixo continua a valer mais do que um traço.
   */
  async storageUsed(): Promise<Espaco> {
    try {
      const r = await callAdmin<{
        bytes: number
        galerias?: { bytes: number }
        eventos?: { bytes: number }
        site?: { bytes: number }
        incompleto?: boolean
        porque?: string | null
      }>({ action: 'usage' })
      return {
        total: r.bytes,
        galerias: r.galerias?.bytes ?? null,
        eventos: r.eventos?.bytes ?? null,
        site: r.site?.bytes ?? null,
        incompleto: Boolean(r.incompleto),
        porque: r.porque ?? null,
      }
    } catch {
      /*
        A soma da tabela é sempre por baixo — não conta miniaturas, nem os
        envios dos convidados, nem o bucket do site. Vai marcada como
        incompleta, porque um número por baixo sobre espaço livre é exactamente
        o número que faz alguém sair para um casamento sem espaço.
      */
      const { data, error } = await supabase().from('fotos_por_galeria').select('bytes')
      if (error) throw new Error(error.message)
      const soma = (data ?? []).reduce((t, r) => t + ((r.bytes as number) ?? 0), 0)
      return {
        total: soma, galerias: null, eventos: null, site: null,
        incompleto: true, porque: 'so_a_conta_da_base_de_dados',
      }
    }
  },

  /**
   * URLs de leitura para o painel pré-visualizar a galeria como o cliente a vê.
   * Passa pela Edge Function porque as credenciais do R2 nunca chegam ao
   * browser — nem ao do admin.
   */
  /**
   * Liga ou desliga a entrada sem password, e devolve o segredo quando liga.
   *
   * Ligar duas vezes gera um segredo novo, e é assim que se retira o acesso a
   * um link que já saiu de casa: o antigo deixa de abrir no mesmo instante.
   */
  async acessoLivre(galleryId: string, ligar: boolean): Promise<string | null> {
    const { data, error } = await supabase().rpc('definir_acesso_livre', {
      p_gallery: galleryId,
      p_ligar: ligar,
    })
    if (error) throw new Error(error.message)
    return (data as string) ?? null
  },

  async readUrls(keys: string[], nomes?: string[]): Promise<string[]> {
    if (keys.length === 0) return []
    /*
      Em fatias, porque a função recusa mais de mil chaves de uma vez. Uma
      galeria de quatrocentas fotografias pede o original, a miniatura e a cópia
      leve de cada uma, e isso passa o tecto sem ninguém dar por isso: era a
      pré-visualização a falhar inteira na galeria grande e a funcionar na
      pequena.
    */
    const FATIA = 400
    const saida: string[] = []
    for (let i = 0; i < keys.length; i += FATIA) {
      const { urls } = await callAdmin<{ urls: string[] }>({
        action: 'read-urls',
        keys: keys.slice(i, i + FATIA),
        // Uma chave com nome sai como anexo, para o download se comportar aqui
        // como se comporta na galeria do cliente.
        ...(nomes ? { nomes: nomes.slice(i, i + FATIA) } : {}),
      })
      saida.push(...urls)
    }
    return saida
  },

  /** Ids das fotografias marcadas pelo cliente — lido no painel. */
  async listFavorites(galleryId: string): Promise<string[]> {
    const { data, error } = await supabase()
      .from('gallery_favorites')
      .select('photo_id')
      .eq('gallery_id', galleryId)
      .limit(1000)
    if (error) throw new Error(error.message)
    return (data ?? []).map((r) => r.photo_id as string)
  },

  async logEvent(token: string, body: Record<string, unknown>) {
    // Best-effort: o registo nunca deve estragar o download do cliente.
    try {
      await fetch(functionsUrl('gallery-log'), {
        method: 'POST',
        /*
          `keepalive` porque este pedido sai no pior momento possível: logo a
          seguir a entregar um ficheiro ao browser.

          O download de uma fotografia é agora um link para o R2, e há browsers
          — os de telemóvel em particular — que ao seguir esse link saem da
          página. Um `fetch` normal é cancelado quando isso acontece, e o
          registo morre a meio caminho sem deixar rasto. Com `keepalive` o
          browser compromete-se a acabar o envio mesmo que a página desapareça.

          Foi o que explicou uma cliente dizer que tinha descarregado e o
          painel não mostrar nada, enquanto ao testar no computador aparecia
          sempre: no computador o link não navega, logo o pedido não era
          cancelado, e o problema ficava invisível de dentro.
        */
        keepalive: true,
        headers: {
          'content-type': 'application/json',
          apikey: anonKey(),
          Authorization: `Bearer ${anonKey()}`,
        },
        body: JSON.stringify({ token, ...body }),
      })
    } catch { /* ignora */ }
  },

  /**
   * Marca ou desmarca uma fotografia como favorita do cliente.
   *
   * Ao contrário do registo de atividade, aqui o resultado interessa: se falhar,
   * o coração tem de voltar atrás, senão o cliente fica a pensar que escolheu
   * uma fotografia que nós nunca vamos ver.
   */
  async setFavorite(token: string, photoId: string, on: boolean) {
    const res = await fetch(functionsUrl('gallery-favorite'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        apikey: anonKey(),
        Authorization: `Bearer ${anonKey()}`,
      },
      body: JSON.stringify({ token, photoId, on }),
    })
    if (!res.ok) throw new Error('favorite_failed')
  },

  /**
   * Entrar numa galeria: com a password, ou com o segredo que o link traz.
   *
   * Um dos dois, nunca os dois. Quem entra por link não escreve nada; quem
   * entra por password não tem segredo nenhum no endereço.
   */
  async access(slug: string, password: string, token?: string): Promise<GalleryAccess> {
    const res = await fetch(functionsUrl('gallery-access'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // A Edge Function corre sem verificação de JWT, mas o gateway do
        // Supabase continua a exigir a apikey.
        apikey: anonKey(),
        Authorization: `Bearer ${anonKey()}`,
      },
      body: JSON.stringify(token ? { slug, token } : { slug, password }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error === 'invalid_credentials' ? 'invalid_credentials' : 'server_error')
    }
    return res.json()
  },
}

export const api = DEMO ? demoApi : realApi
export type GalleryApi = typeof realApi
