/** O máximo de linhas que a API do Supabase devolve num pedido. */
const PAGINA = 1000

/**
 * Lê uma consulta até ao fim, página a página.
 *
 * A API corta às mil linhas e não avisa: a resposta vem bem formada, só que
 * incompleta. A consulta tem de vir ordenada por uma coisa única, senão a mesma
 * linha pode aparecer em duas páginas e outra em nenhuma.
 */
export async function todasAsLinhas<T, E>(
  pagina: (de: number, ate: number) => PromiseLike<{ data: T[] | null; error: E | null }>,
): Promise<{ data: T[]; error: E | null }> {
  const data: T[] = []
  for (let de = 0; ; de += PAGINA) {
    const r = await pagina(de, de + PAGINA - 1)
    if (r.error) return { data, error: r.error }
    data.push(...(r.data ?? []))
    if ((r.data?.length ?? 0) < PAGINA) return { data, error: null }
  }
}

/**
 * Parte uma lista de ids em grupos.
 *
 * Os ids de um filtro `in` vão no endereço do pedido, e um endereço com dois mil
 * deles é recusado antes de chegar à base de dados.
 */
export function grupos<T>(lista: T[], tamanho = 150): T[][] {
  const r: T[][] = []
  for (let i = 0; i < lista.length; i += tamanho) r.push(lista.slice(i, i + tamanho))
  return r
}
