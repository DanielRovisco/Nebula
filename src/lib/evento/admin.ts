/**
 * O lado do painel: criar eventos, ver o que os convidados carregaram, moderar.
 *
 * Ao contrário do lado do convidado, aqui fala-se com o Supabase directamente.
 * Dá para isso porque as políticas RLS das tabelas `events` e `event_media`
 * amarram tudo ao dono do evento: um pedido sem sessão não vê linha nenhuma, e
 * um pedido com sessão vê só os eventos dele. A regra vive na base de dados,
 * onde não depende de o browser se portar bem.
 */
import { supabase } from '../gallery/config'
import { callAdmin } from '../gallery/api'
import { grupos, todasAsLinhas } from '../linhas'

export interface Evento {
  id: string
  slug: string
  couple_name: string
  event_date: string
  reveal_at: string | null
  upload_window_ends_at: string
  retain_until: string | null
  guests_see_gallery: boolean
  guests_can_download: boolean
  moderation: boolean
  max_file_bytes: number
  max_total_bytes: number
  bytes_used: number
  download_token: string
  created_at: string
}

export interface MediaAdmin {
  id: string
  kind: 'foto' | 'video'
  storage_key: string
  thumb_key: string | null
  original_name: string | null
  content_type: string | null
  size_bytes: number
  uploaded_by_name: string | null
  status: 'pendente' | 'aprovado' | 'escondido'
  deleted_at: string | null
  created_at: string
  /** Preenchidos depois, por `assinar`. */
  url?: string
  thumbUrl?: string
}

/** 90 dias é o que se promete por omissão, e o que se dá se ninguém mexer. */
export const JANELA_DIAS = 90

export const slugificar = (texto: string) =>
  texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, '-e-')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)

export async function listarEventos(): Promise<Evento[]> {
  const { data, error } = await supabase()
    .from('events')
    .select('*')
    .order('event_date', { ascending: false })
  if (error) throw error
  return (data ?? []) as Evento[]
}

export async function lerEvento(id: string): Promise<Evento> {
  const { data, error } = await supabase().from('events').select('*').eq('id', id).single()
  if (error) throw error
  return data as Evento
}

export async function criarEvento(campos: {
  couple_name: string
  slug: string
  event_date: string
  upload_window_ends_at: string
  moderation: boolean
  guests_see_gallery: boolean
  /* Por omissão fica o que a coluna diz, que é "podem". */
  guests_can_download?: boolean
  reveal_at: string | null
}): Promise<Evento> {
  const { data: sessao } = await supabase().auth.getUser()
  const { data, error } = await supabase()
    .from('events')
    .insert({ ...campos, owner_id: sessao.user!.id })
    .select('*')
    .single()
  if (error) throw error
  return data as Evento
}

export async function guardarEvento(id: string, campos: Partial<Evento>): Promise<void> {
  const { error } = await supabase()
    .from('events')
    .update({ ...campos, updated_at: new Date().toISOString() })
    .eq('id', id)
  if (error) throw error
}

/**
 * Apaga um evento inteiro. É a única coisa aqui que não tem volta.
 *
 * Os ficheiros são apagados do R2 primeiro, e só depois as linhas. Pela ordem
 * contrária ficavam gigabytes no bucket sem nenhum registo a dizer que
 * existiam: pagos para sempre e impossíveis de encontrar, porque as chaves
 * viviam nas linhas que se acabaram de apagar.
 *
 * Quem chama isto tem de ter confirmado com o nome do casal escrito à mão. Não
 * é teatro: um `confirm()` a seguir a um clique errado é respondido com "sim"
 * sem se ler, e do outro lado está o casamento inteiro de alguém.
 */
export async function apagarEvento(id: string): Promise<{ ficheiros: number }> {
  const linhas = await todasAsLinhas((de, ate) => supabase()
    .from('event_media')
    .select('storage_key, thumb_key')
    .eq('event_id', id)
    .order('id')
    .range(de, ate))

  const chaves = linhas.flatMap((l) =>
    [l.storage_key as string, ...(l.thumb_key ? [l.thumb_key as string] : [])],
  )

  // Em blocos: o `delete` do R2 tem tecto por pedido, e um casamento grande
  // passa dele com folga.
  for (let i = 0; i < chaves.length; i += 500) {
    const { failed } = await callAdmin<{ failed?: string[] }>({
      action: 'delete', keys: chaves.slice(i, i + 500),
    })
    // Parar aqui deixa as linhas, e com elas a maneira de voltar a tentar.
    if (failed?.length) throw new Error('Alguns ficheiros não saíram do armazenamento. Tenta outra vez.')
  }

  const { error } = await supabase().from('events').delete().eq('id', id)
  if (error) throw error
  return { ficheiros: chaves.length }
}

export async function listarMedia(eventId: string): Promise<MediaAdmin[]> {
  return todasAsLinhas<MediaAdmin>((de, ate) => supabase()
    .from('event_media')
    .select('*')
    .eq('event_id', eventId)
    // O lixo geriu-se no painel dos noivos, que é de quem são as fotografias.
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .order('id')
    .range(de, ate))
}

/**
 * Põe URLs assinados nas linhas.
 *
 * Assina a miniatura quando existe, e o ficheiro grande só quando não existe.
 * Numa página com trezentas fotografias, assinar as trezentas em tamanho real
 * era mandar o painel descarregar gigabytes para mostrar uma grelha.
 */
export async function assinar(linhas: MediaAdmin[]): Promise<MediaAdmin[]> {
  if (!linhas.length) return linhas

  /*
    Duas chaves por linha, e não uma.

    Assinava-se `thumb_key ?? storage_key` e punha-se o mesmo endereço nos dois
    campos. Dava jeito enquanto nada precisava do ficheiro grande, mas mente nos
    dois sentidos: num vídeo sem miniatura o `thumbUrl` apontava para o próprio
    vídeo — e uma `<img>` com um MP4 dentro é o ícone de imagem partida — e numa
    fotografia com miniatura o `url` apontava para a miniatura em vez do
    original.

    A miniatura fica nula quando não existe, que é o que deixa quem desenha a
    grelha decidir o que mostrar.
  */
  const resultado: MediaAdmin[] = []

  /*
    Às fatias: o `read-urls` recusa mais de mil chaves de uma vez, e um
    casamento com seiscentos ficheiros já lá chegava com duas chaves cada.
  */
  const POR_VEZ = 400
  for (let i = 0; i < linhas.length; i += POR_VEZ) {
    const fatia = linhas.slice(i, i + POR_VEZ)
    const chaves: string[] = []
    const onde = fatia.map((l) => {
      const original = chaves.push(l.storage_key) - 1
      const mini = l.thumb_key ? chaves.push(l.thumb_key) - 1 : -1
      return { original, mini }
    })
    const { urls } = await callAdmin<{ urls: string[] }>({ action: 'read-urls', keys: chaves })
    fatia.forEach((l, j) => {
      resultado.push({
        ...l,
        url: urls[onde[j].original],
        thumbUrl: onde[j].mini >= 0 ? urls[onde[j].mini] : undefined,
      })
    })
  }
  return resultado
}

export async function mudarEstado(ids: string[], status: MediaAdmin['status']): Promise<void> {
  if (!ids.length) return
  for (const grupo of grupos(ids)) {
    const { error } = await supabase().from('event_media').update({ status }).in('id', grupo)
    if (error) throw error
  }
}

/**
 * Manda para o lixo. Não apaga.
 *
 * O ficheiro fica no R2 e a linha fica na base de dados, fora da vista. Quem
 * decide apagar mesmo são os noivos, no painel deles, onde a acção tem outro
 * nome e outra cor. Estas fotografias não são nossas.
 */
export async function apagarMedia(linhas: MediaAdmin[]): Promise<void> {
  for (const grupo of grupos(linhas.map((l) => l.id))) {
    const { error } = await supabase()
      .from('event_media')
      .update({ deleted_at: new Date().toISOString() })
      .in('id', grupo)
    if (error) throw error
  }
}
