/**
 * A fila de uploads dos convidados.
 *
 * O problema que esta fila resolve não é técnico, é do sítio: num casamento, a
 * rede é má. Cento e cinquenta pessoas no mesmo canto de uma quinta, com um
 * único poste a servir toda a gente, e metade delas a filmar. Um upload que
 * dependa de a ligação aguentar do princípio ao fim vai falhar, e a convidada
 * que perdeu três minutos a olhar para uma barra não tenta segunda vez.
 *
 * Por isso os ficheiros entram primeiro no IndexedDB e só depois sobem. Uma vez
 * escolhidos, estão guardados: a convidada pode bloquear o telemóvel, sair da
 * página, ficar sem rede, apanhar boleia para casa, e o envio continua da
 * próxima vez que abrir o link. Nada se perde por se ter fechado o separador.
 *
 * Guarda-se o `File` tal e qual, sem tocar nos bytes. É o que garante a
 * qualidade original que foi prometida, e é também o que permite retomar: um
 * blob no IndexedDB sobrevive ao recarregar, ao contrário de uma referência a
 * um ficheiro do disco, que morre com a página.
 */

const BD = 'nebula-eventos'
const LOJA = 'ficheiros'
const VERSAO = 1

/**
 * A chave deste browser, por evento.
 *
 * É o mais perto de uma identidade que esta página tem, e de propósito: não
 * viaja para lado nenhum a não ser com os uploads, não diz quem a pessoa é, e
 * desaparece se ela limpar os dados do site. Serve uma coisa só, que é deixá-la
 * apagar o que ela própria enviou.
 */
export function minhaChave(slug: string): string {
  const nome = `nebula-chave-${slug}`
  try {
    const guardada = localStorage.getItem(nome)
    if (guardada) return guardada
    const nova = [...crypto.getRandomValues(new Uint8Array(16))]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
    localStorage.setItem(nome, nova)
    return nova
  } catch {
    // Modo privado sem armazenamento: gera-se uma para esta sessão. Perde-se
    // ao fechar, e o pior que acontece é deixar de dar para apagar o que se
    // enviou. O upload em si continua a funcionar.
    return [...crypto.getRandomValues(new Uint8Array(16))]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  }
}

export type EstadoItem = 'espera' | 'a-enviar' | 'feito' | 'erro'

export interface ItemFila {
  id: string
  slug: string
  /**
   * Os bytes do ficheiro. Postos a nulo depois de subir, para não encher o
   * telemóvel.
   *
   * `ArrayBuffer` e não `Blob`, e isto é a peça que faz a coisa funcionar.
   *
   * Um `File` escolhido num `<input>` é uma referência para um ficheiro
   * temporário do sistema, e no Safari do iPhone essa referência morre quando a
   * página fecha: ao voltar, o que lá está já não se lê. Guardar um `Blob` no
   * IndexedDB parecia resolver, mas o Safari trata blobs guardados de forma
   * própria e nem sempre os devolve inteiros.
   *
   * Um `ArrayBuffer` são bytes e mais nada. Todos os browsers o copiam para o
   * IndexedDB e o devolvem tal e qual. É a única forma de a fotografia estar
   * mesmo lá quando a pessoa voltar.
   */
  dados: ArrayBuffer | null
  /**
   * Miniatura, guardada mesmo depois de o original ir embora.
   *
   * São umas dezenas de quilobytes por fotografia, e é o que faz a grelha ter
   * imagens em vez de nomes de ficheiros, inclusive sem rede e antes de o
   * upload começar. Também em bytes, pela mesma razão.
   */
  miniatura?: ArrayBuffer | null
  nome: string
  tipo: string
  tamanho: number
  estado: EstadoItem
  tentativas: number
  /** Progresso do envio, de 0 a 1. Não é guardado entre sessões. */
  progresso: number
  /**
   * A partir de quando vale a pena tentar outra vez, em milissegundos.
   *
   * Existe para o descanso entre tentativas de um ficheiro não ser o descanso
   * de todos: enquanto este espera, os outros seguem.
   */
  tentarApos?: number
  /**
   * A chave no R2, escrita assim que o PUT passa.
   *
   * É o que impede o mesmo ficheiro de subir duas vezes. Sem isto, uma falha no
   * passo seguinte (o registo) mandava a fila repetir tudo do princípio, e o
   * primeiro ficheiro ficava no bucket para sempre, pago e sem ninguém saber
   * que lá estava.
   */
  key?: string
  /** Chave da miniatura, pela mesma razão. */
  thumbKey?: string
  /** Id da linha na base de dados, para o convidado poder ver o que carregou. */
  mediaId?: string
  erro?: string
  criadoEm: number
  /** Nome que a pessoa escreveu, se escreveu. */
  autor?: string
  /**
   * Verdadeiro quando os bytes não couberam no armazenamento do browser.
   *
   * Acontece com vídeos muito grandes. O envio funciona na mesma enquanto a
   * página estiver aberta, mas fechá-la perde o ficheiro, e isso tem de ser
   * dito a quem está do outro lado em vez de descoberto mais tarde.
   */
  soMemoria?: boolean
}

/**
 * Acima deste tamanho não se copia o ficheiro: envia-se o original.
 *
 * Copiar obriga a ter os bytes todos em memória de uma vez. Para fotografias
 * (5 a 15 MB) não custa nada; para um vídeo de 400 MB era pedir a um telemóvel
 * antigo que o fizesse a meio de uma festa, e o que se ganhava em segurança
 * perdia-se num separador que rebenta.
 */
const LIMITE_COPIA = 200 * 1024 * 1024

/**
 * Uma cópia dos bytes, independente do ficheiro que está no disco.
 *
 * Um `File` escolhido num `<input>` não é uma fotografia: é uma referência para
 * uma cópia temporária que o sistema fez. Guardá-lo no IndexedDB guarda a
 * referência, e no Safari do iPhone essa referência morre quando a página
 * fecha. Reabrir e encontrar um ficheiro ilegível era exactamente o que estava
 * a acontecer: as fotografias escolhidas antes de fechar nunca subiam, e as
 * escolhidas depois subiam sempre, porque essas ainda estavam vivas em memória.
 *
 * Copiar os bytes desfaz isso. O que fica guardado passa a ser a fotografia, e
 * não a morada dela.
 */
export async function copiaDuravel(blob: Blob): Promise<ArrayBuffer | null> {
  if (blob.size === 0 || blob.size > LIMITE_COPIA) return null
  try {
    const bytes = await bytesDe(blob)
    return bytes.byteLength > 0 ? bytes : null
  } catch {
    return null
  }
}

/**
 * Lê um blob para memória.
 *
 * `Blob.arrayBuffer()` só existe a partir do Safari 14, e um telemóvel de
 * casamento pode ser de qualquer ano. O `FileReader` existe em tudo, e é para
 * isso que serve o segundo caminho.
 */
export function bytesDe(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer()
  return new Promise((ok, falha) => {
    const leitor = new FileReader()
    leitor.onload = () => ok(leitor.result as ArrayBuffer)
    leitor.onerror = () => falha(leitor.error ?? new Error('nao_deu_para_ler'))
    leitor.readAsArrayBuffer(blob)
  })
}

/**
 * Se ainda se consegue ler o ficheiro.
 *
 * Devolve `false` só quando há certeza de que não dá. Na dúvida diz que sim, e
 * é de propósito: esta pergunta serve para dar um recado melhor a quem está do
 * outro lado, nunca para impedir uma tentativa.
 *
 * A primeira versão fazia o contrário. Usava `arrayBuffer()` sem alternativa,
 * e num browser onde esse método não existe a chamada rebentava, a resposta era
 * "não dá", e todas as fotografias apareciam com "escolhe outra vez" sem uma
 * única tentativa de as enviar. Uma verificação que recusa o que não percebe é
 * pior do que verificação nenhuma.
 */
export async function legivel(blob: Blob | null | undefined): Promise<boolean> {
  if (!blob) return false
  if (blob.size === 0) return false
  try {
    await bytesDe(blob.slice(0, 1))
    return true
  } catch {
    return false
  }
}

/**
 * Os ficheiros acabados de escolher, ainda em memória.
 *
 * Ler trinta fotografias para bytes demora, e o envio não tem de esperar por
 * isso: começa com o `File` original, que está vivo enquanto a página estiver
 * aberta, enquanto a cópia para o disco corre por trás. Quem chegar depois de
 * um recarregamento já encontra os bytes guardados.
 */
const emMemoria = new Map<string, File>()

export const guardarEmMemoria = (id: string, f: File) => emMemoria.set(id, f)
export const esquecerDaMemoria = (id: string) => emMemoria.delete(id)

/**
 * O ficheiro pronto a enviar: o original se ainda cá estiver, senão os bytes
 * guardados.
 */
export function paraEnviar(item: ItemFila): Blob | null {
  const vivo = emMemoria.get(item.id)
  if (vivo && vivo.size > 0) return vivo
  if (item.dados && item.dados.byteLength > 0) {
    return new Blob([item.dados], { type: item.tipo })
  }
  return null
}

let bd: Promise<IDBDatabase> | null = null

function abrir(): Promise<IDBDatabase> {
  if (bd) return bd
  bd = new Promise((ok, falha) => {
    const p = indexedDB.open(BD, VERSAO)
    p.onupgradeneeded = () => {
      const d = p.result
      if (!d.objectStoreNames.contains(LOJA)) {
        const loja = d.createObjectStore(LOJA, { keyPath: 'id' })
        loja.createIndex('slug', 'slug')
      }
    }
    p.onsuccess = () => ok(p.result)
    p.onerror = () => falha(p.error)
  })
  return bd
}

async function tx<T>(modo: IDBTransactionMode, fn: (loja: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await abrir()
  return new Promise((ok, falha) => {
    const t = d.transaction(LOJA, modo)
    const pedido = fn(t.objectStore(LOJA))
    pedido.onsuccess = () => ok(pedido.result)
    pedido.onerror = () => falha(pedido.error)
  })
}

/** Tudo o que está guardado para este evento, do mais antigo para o mais novo. */
export async function listar(slug: string): Promise<ItemFila[]> {
  const d = await abrir()
  return new Promise((ok, falha) => {
    const t = d.transaction(LOJA, 'readonly')
    const p = t.objectStore(LOJA).index('slug').getAll(slug)
    p.onsuccess = () => ok((p.result as ItemFila[]).sort((a, b) => a.criadoEm - b.criadoEm))
    p.onerror = () => falha(p.error)
  })
}

export async function guardar(item: ItemFila): Promise<void> {
  await tx('readwrite', (l) => l.put(item) as IDBRequest<IDBValidKey>)
}

export async function apagar(id: string): Promise<void> {
  esquecerDaMemoria(id)
  await tx('readwrite', (l) => l.delete(id) as unknown as IDBRequest<undefined>)
}

/**
 * O tipo do ficheiro, pelo nome quando o browser não o diz.
 *
 * Há Androids que entregam um HEIC ou um MOV sem tipo nenhum. O servidor só
 * aceita imagens e vídeos, e uma fotografia boa era recusada por vir sem rótulo.
 */
const TIPOS: Record<string, string> = {
  heic: 'image/heic', heif: 'image/heif', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  png: 'image/png', webp: 'image/webp', avif: 'image/avif', dng: 'image/x-adobe-dng',
  mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/x-m4v', '3gp': 'video/3gpp',
  webm: 'video/webm',
}
export const tipoDe = (f: { name: string; type: string }): string =>
  f.type || TIPOS[f.name.split('.').pop()?.toLowerCase() ?? ''] || 'application/octet-stream'

/**
 * Põe ficheiros na fila. Não envia nada: só os guarda.
 *
 * A separação é de propósito. Escolher ficheiros tem de ser instantâneo mesmo
 * com trinta fotografias de uma vez, e o envio é outro assunto, que corre ao
 * seu ritmo e pode ser interrompido sem consequências.
 */
export async function juntar(slug: string, ficheiros: File[], autor?: string): Promise<ItemFila[]> {
  const agora = Date.now()
  const itens: ItemFila[] = ficheiros.map((f, i) => ({
    id: `${agora}-${i}-${Math.random().toString(36).slice(2, 8)}`,
    slug,
    // Os bytes entram a seguir, em segundo plano. O ficheiro em si fica em
    // memória já, para o envio poder começar sem esperar pela cópia.
    dados: null,
    nome: f.name,
    tipo: tipoDe(f),
    tamanho: f.size,
    estado: 'espera',
    tentativas: 0,
    progresso: 0,
    criadoEm: agora + i,
    autor,
  }))
  for (let i = 0; i < itens.length; i++) {
    guardarEmMemoria(itens[i].id, ficheiros[i])
    await guardar(itens[i])
  }
  return itens
}

/**
 * Apaga o que já subiu e ficou para trás.
 *
 * Corre-se à entrada, e não a seguir a cada envio, porque o que interessa é que
 * o espaço não fique preso indefinidamente, não que seja libertado no segundo
 * exacto. Os registos e as miniaturas ficam (é o que permite ao convidado ver o
 * que carregou); o que se larga é o original, que é onde estão os bytes todos.
 */
export async function limparEnviados(slug: string): Promise<void> {
  for (const it of await listar(slug)) {
    if (it.estado === 'feito' && it.dados) {
      esquecerDaMemoria(it.id)
      await guardar({ ...it, dados: null })
    }
  }
}
