// Edge Function: operações de storage reservadas ao admin.
//
//   { action: 'upload-url', galleryId, fileName, contentType, kind }
//     → devolve { key, url } com um PUT pré-assinado. O ficheiro sobe do
//       browser direto para o R2, sem passar por aqui — é o que permite
//       carregar galerias inteiras sem estourar limites da função.
//
//   { action: 'delete', keys: [...] }
//     → apaga objetos do R2.
//
//   { action: 'read-urls', keys: [...], nomes?: [...] }
//     → devolve GETs pré-assinados de curta duração. Serve para o painel
//       pré-visualizar uma galeria exatamente como o cliente a vê, sem ter de
//       saber a password dele.
//
//   { action: 'usage' }
//     → o espaço realmente ocupado nos dois buckets, perguntado ao R2: tudo o
//       que lá está, galerias de cliente, envios de convidados e estação de
//       impressão incluídos, repartido e com aviso quando o número não fecha.
//
// Deploy:  supabase functions deploy admin-storage
// (SEM --no-verify-jwt: o gateway do Supabase valida o token antes de chegar
// aqui, e a verificação abaixo confirma que é mesmo um utilizador válido.)

import { createClient } from 'jsr:@supabase/supabase-js@2'
import {
  bucketSize, cors, deleteObjects, json, presign, presignDownload, type BucketKind,
} from '../_shared/r2.ts'

const UPLOAD_TTL = 60 * 15 // 15 min para começar o upload
const READ_TTL = 60 * 60 * 2 // 2h, igual ao que o cliente recebe

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  // Confirma que quem chama é um utilizador autenticado. O gateway já filtra
  // pedidos sem JWT, mas um anon key sozinho também passaria por lá — esta
  // verificação é a que distingue "tem uma chave pública" de "fez login".
  const authHeader = req.headers.get('Authorization') ?? ''
  const userClient = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } },
  )
  const { data: userData, error: userError } = await userClient.auth.getUser()
  if (userError || !userData.user) return json({ error: 'unauthorized' }, 401)

  /*
    Ter conta não chega: tem de ser uma conta nossa.

    A base de dados já faz esta pergunta em todas as políticas, e esta função não
    a fazia. Quem entrasse com outra conta qualquer via a base de dados vazia,
    mas podia ler e apagar os ficheiros todos por aqui.
  */
  const { data: nosso, error: erroAdmin } = await userClient.rpc('is_admin')
  if (erroAdmin) return json({ error: 'server_error' }, 500)
  if (nosso !== true) return json({ error: 'unauthorized' }, 401)

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return json({ error: 'bad_request' }, 400)
  }

  // 'public' escreve no bucket das imagens do site; por omissão, o privado.
  const bucket: BucketKind = body.bucket === 'public' ? 'public' : 'private'

  if (body.action === 'upload-url') {
    const galleryId = String(body.galleryId ?? '')
    const fileName = String(body.fileName ?? '')
    const contentType = String(body.contentType ?? 'application/octet-stream')
    const kind = body.kind === 'thumb' ? 'thumb' : 'full'
    if (!galleryId || !fileName) return json({ error: 'missing_fields' }, 400)

    // O nome do ficheiro entra no caminho: limpa-o para não permitir escapar da
    // pasta da galeria nem escrever noutro sítio do bucket.
    const safe = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
    const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
    const key =
      kind === 'thumb'
        ? `${galleryId}/thumbs/${stamp}.webp`
        : `${galleryId}/${stamp}-${safe}`

    const url = await presign(key, 'PUT', UPLOAD_TTL, { 'content-type': contentType }, bucket)
    return json({ key, url })
  }

  if (body.action === 'read-urls') {
    const keys = Array.isArray(body.keys) ? body.keys.map(String) : []
    // Limite defensivo: uma galeria são centenas de ficheiros, não milhares, e
    // assinar sem tecto era um convite a usar isto como oráculo de URLs.
    if (!keys.length || keys.length > 1000) return json({ error: 'bad_request' }, 400)
    /*
      Um nome por chave, quando vem, faz o R2 devolver esse ficheiro como anexo.
      Serve para a pré-visualização do painel: sem isto, descarregar ali abria o
      vídeo num separador em vez de o guardar, e o que se está a conferir é
      precisamente a entrega do cliente.
    */
    const nomes = Array.isArray(body.nomes) ? body.nomes.map(String) : []
    const urls = await Promise.all(keys.map((k, i) => (
      nomes[i]
        ? presignDownload(k, nomes[i], READ_TTL, bucket)
        : presign(k, 'GET', READ_TTL, undefined, bucket)
    )))
    return json({ urls })
  }

  if (body.action === 'usage') {
    /*
      Os dois buckets em paralelo. São duas listagens independentes e esperar
      por uma para começar a outra só faria o painel demorar o dobro.

      Se um deles falhar, devolve-se o outro na mesma com o erro à frente: o
      espaço é informação secundária no painel, e recusar a resposta inteira
      por causa de um bucket seria pior do que dar meia.
    */
    const [priv, pub] = await Promise.allSettled([bucketSize('private'), bucketSize('public')])
    const ler = (r: PromiseSettledResult<Awaited<ReturnType<typeof bucketSize>>>) =>
      r.status === 'fulfilled'
        ? { ...r.value, erro: false }
        : { bytes: 0, objects: 0, truncado: false, eventos: 0, erro: true }
    const privado = ler(priv)
    const site = ler(pub)

    /*
      O número sai repartido, e diz quando está incompleto.

      Uma listagem que falha devolvia zero e somava-se em silêncio: o painel
      mostrava só o bucket do site e lia-se como sendo tudo. Quem confia nele
      para saber se tem espaço para o casamento de sábado precisa de saber que
      o número não é de fiar, e não de um número pequeno e tranquilizador.
    */
    const incompleto = privado.erro || site.erro || privado.truncado || site.truncado

    return json({
      // As galerias de cliente e a estação de impressão partilham o bucket
      // privado com os envios dos convidados; estes saem à parte.
      galerias: { ...privado, bytes: privado.bytes - privado.eventos },
      eventos: { bytes: privado.eventos },
      site,
      bytes: privado.bytes + site.bytes,
      objects: privado.objects + site.objects,
      incompleto,
      porque: privado.erro
        ? 'nao_consegui_ler_o_privado'
        : site.erro
          ? 'nao_consegui_ler_o_site'
          : (privado.truncado || site.truncado)
            ? 'ficheiros_a_mais_para_contar'
            : null,
    })
  }

  if (body.action === 'delete') {
    const keys = Array.isArray(body.keys) ? body.keys.map(String) : []
    if (!keys.length) return json({ deleted: 0, failed: [] })
    const failed = await deleteObjects(keys, bucket)
    return json({ deleted: keys.length - failed.length, failed })
  }

  return json({ error: 'unknown_action' }, 400)
})
