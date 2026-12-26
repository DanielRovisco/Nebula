/** O máximo de linhas que a API do Supabase devolve num pedido. */
const PAGINA = 1000

/**
 * Lê uma consulta até ao fim, página a página.
 *
 * A API corta às mil linhas e não avisa: a resposta vem bem formada, só que
 * incompleta. Num painel isso são contagens erradas; a apagar, são ficheiros que
 * ficam no armazenamento para sempre. A consulta tem de vir ordenada por uma
 * coisa única, senão uma linha pode sair em duas páginas e outra em nenhuma.
 *
 * As Edge Functions têm a sua cópia em `supabase/functions/_shared/linhas.ts`,
 * porque são publicadas à parte e não alcançam esta pasta.
 */
export async function todasAsLinhas<T>(
  pagina: (de: number, ate: number) =>
    PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const tudo: T[] = []
  for (let de = 0; ; de += PAGINA) {
    const { data, error } = await pagina(de, de + PAGINA - 1)
    if (error) throw new Error(error.message)
    tudo.push(...(data ?? []))
    if ((data?.length ?? 0) < PAGINA) return tudo
  }
}

/** Parte uma lista em grupos: os ids de um filtro vão no endereço, que tem tecto. */
export function grupos<T>(lista: T[], tamanho = 150): T[][] {
  const r: T[][] = []
  for (let i = 0; i < lista.length; i += tamanho) r.push(lista.slice(i, i + tamanho))
  return r
}
