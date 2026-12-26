// Acesso ao Cloudflare R2 a partir das Edge Functions.
//
// As credenciais do R2 vivem só aqui, nos secrets do Supabase — nunca chegam ao
// browser. O que o browser recebe são URLs pré-assinados de curta duração: um
// PUT para carregar (só o admin autenticado os obtém) e GETs para ver e
// descarregar (só depois de acertar na password da galeria).
//
// Secrets necessários:
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
//   R2_JURISDICTION (opcional: 'eu' ou 'fedramp')
import { AwsClient } from 'https://esm.sh/aws4fetch@1.0.20'

const accountId = Deno.env.get('R2_ACCOUNT_ID')!

// Dois buckets com propósitos opostos: as galerias de cliente são privadas e
// só se abrem com URLs assinados; as imagens do site são públicas, porque uma
// página pública não pode depender de links que expiram.
const BUCKETS = {
  private: Deno.env.get('R2_BUCKET') ?? 'galleries',
  public: Deno.env.get('R2_PUBLIC_BUCKET') ?? 'nebula-site',
} as const

export type BucketKind = keyof typeof BUCKETS

/*
  Buckets criados com jurisdição — o nosso é da União Europeia, porque guarda
  fotografias de pessoas identificáveis — respondem noutro endereço:
  `<conta>.eu.r2...` em vez de `<conta>.r2...`. Assinar contra o endereço
  errado não dá um erro de permissões que se perceba: dá "bucket não
  encontrado", como se o bucket não existisse de todo.
*/
const jurisdicao = Deno.env.get('R2_JURISDICTION')?.trim().toLowerCase()
export const R2_ENDPOINT = `https://${accountId}${jurisdicao ? `.${jurisdicao}` : ''}.r2.cloudflarestorage.com`

const client = new AwsClient({
  accessKeyId: Deno.env.get('R2_ACCESS_KEY_ID')!,
  secretAccessKey: Deno.env.get('R2_SECRET_ACCESS_KEY')!,
  service: 's3',
  region: 'auto',
})

export const objectUrl = (key: string, kind: BucketKind = 'private') =>
  `${R2_ENDPOINT}/${BUCKETS[kind]}/${key.split('/').map(encodeURIComponent).join('/')}`

/**
 * URL assinado para uma operação, válido por `expiresIn` segundos.
 *
 * O R2 aceita a assinatura na query string (`X-Amz-Expires`), que é o que
 * permite entregar o URL ao browser sem lhe dar credenciais.
 */
export async function presign(
  key: string,
  method: 'GET' | 'PUT' | 'DELETE',
  expiresIn: number,
  headers: Record<string, string> = {},
  kind: BucketKind = 'private',
  /**
   * Parâmetros extra a assinar junto com o resto. Usado para o
   * `response-content-disposition`, que faz o R2 devolver o ficheiro como
   * anexo. Têm de ir antes da assinatura: acrescentados depois, a assinatura
   * deixa de bater certo e o R2 responde 403.
   */
  query: Record<string, string> = {},
): Promise<string> {
  const url = new URL(objectUrl(key, kind))
  url.searchParams.set('X-Amz-Expires', String(expiresIn))
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  const signed = await client.sign(url.toString(), {
    method,
    headers,
    aws: { signQuery: true },
  })
  return signed.url
}

/**
 * URL que descarrega o ficheiro em vez de o mostrar, com o nome original.
 *
 * Existe por uma razão concreta: descarregar com `fetch` obriga o bucket a
 * responder com cabeçalhos de CORS, e quando essa configuração falha o
 * download morre com "blocked by CORS policy" — mesmo estando tudo o resto
 * bem. Um link normal para um URL assinado com `response-content-disposition`
 * não é um pedido de CORS de todo: o browser descarrega e não pergunta nada.
 *
 * O nome vai em `filename*` no formato RFC 5987 para sobreviver a acentos, e
 * também em `filename` simples para browsers antigos.
 */
export function presignDownload(
  key: string,
  fileName: string,
  expiresIn: number,
  kind: BucketKind = 'private',
): Promise<string> {
  // Aspas e barras invertidas partiriam o cabeçalho ao meio.
  const seguro = fileName.replace(/["\\]/g, '_')
  const ascii = seguro.replace(/[^\x20-\x7e]/g, '_')
  const disposition =
    `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(seguro)}`
  return presign(key, 'GET', expiresIn, {}, kind, {
    'response-content-disposition': disposition,
  })
}

/**
 * O tamanho de um objeto, perguntado ao R2. Nulo quando não se consegue saber.
 *
 * Serve para não acreditar no tamanho que o browser diz ter enviado.
 */
export async function objectSize(key: string, kind: BucketKind = 'private'): Promise<number | null> {
  try {
    const res = await client.fetch(objectUrl(key, kind), { method: 'HEAD' })
    if (!res.ok) return null
    const n = Number(res.headers.get('content-length'))
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

/**
 * Apaga objetos, cinquenta de cada vez.
 *
 * Em vagas e não tudo ao mesmo tempo: apagar uma selecção de duzentas
 * fotografias são seiscentos ficheiros a contar com miniaturas e cópias leves, e
 * seiscentos pedidos lançados ao mesmo tempo de dentro de uma Edge Function é
 * pedir para esgotar ligações e ficar sem saber o que chegou a ser apagado.
 * Cinquenta de cada vez é rápido na mesma e aguenta-se de pé.
 */
export async function deleteObjects(keys: string[], kind: BucketKind = 'private'): Promise<string[]> {
  const failed: string[] = []
  const VAGA = 50
  for (let i = 0; i < keys.length; i += VAGA) {
    await Promise.all(
      keys.slice(i, i + VAGA).map(async (key) => {
        try {
          const res = await client.fetch(objectUrl(key, kind), { method: 'DELETE' })
          // 404 conta como sucesso: o objetivo era não existir.
          if (!res.ok && res.status !== 404) failed.push(key)
        } catch {
          failed.push(key)
        }
      }),
    )
  }
  return failed
}

export const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, authorization, apikey',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'content-type': 'application/json' },
  })

/**
 * Tamanho real de um bucket, perguntado ao próprio R2.
 *
 * Existe porque o painel mostrava a soma da coluna `size_bytes` da base de
 * dados, e essa soma fica sempre abaixo da verdade: não conta as miniaturas,
 * que são um segundo ficheiro por fotografia; não conta o bucket público das
 * imagens do site, que vive noutra tabela; e não conta o que sobra de um
 * upload que falhou a meio e deixou o objeto sem linha na base de dados.
 *
 * O S3 não tem uma pergunta "quanto ocupa este bucket": tem de se listar tudo
 * e somar. Cada pedido devolve no máximo mil objetos, daí o ciclo.
 */
export async function bucketSize(kind: BucketKind = 'private'): Promise<{
  bytes: number
  objects: number
  /** Verdadeiro se a listagem foi cortada ao fim do tecto de páginas. */
  truncado: boolean
  /**
   * Quanto ocupa o que os convidados carregaram, à parte.
   *
   * Vive no mesmo bucket que as galerias de cliente, debaixo de `eventos/`, e
   * a soma sempre o incluiu. Sai separado para o painel poder dizer de onde
   * vem o número em vez de mostrar um total que se lê como sendo só das
   * galerias — que é como alguém chega a um casamento convencido de que tem
   * espaço.
   */
  eventos: number
}> {
  let bytes = 0
  let objects = 0
  let eventos = 0
  let token: string | undefined
  /*
    Tecto de 50 páginas, ou seja cinquenta mil objetos. Com fotografias de
    alguns megabytes, os 10 GB do plano gratuito chegam muito antes disso. O
    tecto existe para uma configuração errada não pôr a função a listar para
    sempre e a esgotar o tempo dela.
  */
  for (let pagina = 0; pagina < 50; pagina++) {
    const url = new URL(`${R2_ENDPOINT}/${BUCKETS[kind]}`)
    url.searchParams.set('list-type', '2')
    url.searchParams.set('max-keys', '1000')
    if (token) url.searchParams.set('continuation-token', token)

    const res = await client.fetch(url.toString())
    if (!res.ok) throw new Error(`R2 respondeu ${res.status} ao listar ${BUCKETS[kind]}`)
    const xml = await res.text()

    /*
      Lido com expressões regulares e não com um analisador de XML: a resposta
      é gerada por máquina, tem uma forma fixa, e trazer uma biblioteca de XML
      para uma Edge Function só para somar números seria peso a mais.
    */
    /*
      A chave e o tamanho saem do mesmo `<Contents>`, e é preciso lê-los juntos:
      separados, uma lista de chaves e uma lista de tamanhos podiam emparelhar
      mal à primeira chave com um caracter escapado.
    */
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const tamanho = Number(m[1].match(/<Size>(\d+)<\/Size>/)?.[1] ?? 0)
      const chave = m[1].match(/<Key>([^<]*)<\/Key>/)?.[1] ?? ''
      bytes += tamanho
      objects++
      if (chave.startsWith('eventos/')) eventos += tamanho
    }

    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) {
      return { bytes, objects, truncado: false, eventos }
    }
    token = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1]
    if (!token) return { bytes, objects, truncado: false, eventos }
  }
  return { bytes, objects, truncado: true, eventos }
}
