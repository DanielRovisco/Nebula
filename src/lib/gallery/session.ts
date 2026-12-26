import type { GalleryAccess } from './types'

// Guarda o acesso já concedido para que um refresh não obrigue a reescrever a
// password. Vive em sessionStorage (morre com o separador) e nunca contém a
// password, só os URLs assinados, que expiram sozinhos.

// Em minúsculas: o código da galeria não distingue maiúsculas, e um link escrito
// à mão com uma maiúscula tem de encontrar a mesma sessão.
const key = (slug: string) => `nebula-gallery-${slug.toLowerCase()}`
const keySegredo = (slug: string) => `nebula-segredo-${slug.toLowerCase()}`

interface Stored {
  data: GalleryAccess
  expiresAt: number
}

/*
  Uma cópia em memória, para quando o browser não deixa guardar.

  A galeria lê a sessão ao abrir. Sem isto, em navegação privada ou com o espaço
  cheio, quem escrevia a password certa era devolvido ao formulário sem uma
  palavra, tantas vezes quantas tentasse.
*/
const memoria = new Map<string, Stored>()

export function saveSession(slug: string, data: GalleryAccess) {
  const stored: Stored = {
    data,
    // Margem de 60s para não entregar um URL que expira a meio do download.
    expiresAt: Date.now() + (data.expiresIn - 60) * 1000,
  }
  memoria.set(key(slug), stored)
  try {
    sessionStorage.setItem(key(slug), JSON.stringify(stored))
  } catch { /* fica a cópia em memória, que só não sobrevive a um refresh */ }
}

export function loadSession(slug: string): GalleryAccess | null {
  let stored = memoria.get(key(slug)) ?? null
  if (!stored) {
    try {
      const raw = sessionStorage.getItem(key(slug))
      stored = raw ? (JSON.parse(raw) as Stored) : null
    } catch { /* sem sessionStorage, ou com lixo lá dentro: é como não haver */ }
  }
  if (!stored) return null
  if (Date.now() > stored.expiresAt) {
    esquecer(slug)
    return null
  }
  return stored.data
}

function esquecer(slug: string) {
  memoria.delete(key(slug))
  try {
    sessionStorage.removeItem(key(slug))
  } catch { /* nada a fazer */ }
}

/** Sair a sério: a sessão e o segredo do link. */
export function clearSession(slug: string) {
  esquecer(slug)
  try {
    sessionStorage.removeItem(keySegredo(slug))
  } catch { /* nada a fazer */ }
}

/**
 * O segredo com que se entrou, nas galerias abertas só com o link.
 *
 * Sai do endereço mal se entra, e fica aqui até o separador fechar. Os URLs das
 * fotografias duram duas horas; passado esse tempo, quem não tem password não
 * tinha como voltar a entrar sem ir à procura da mensagem original.
 */
export function guardarSegredo(slug: string, segredo: string) {
  try {
    sessionStorage.setItem(keySegredo(slug), segredo)
  } catch { /* volta a precisar do link, nada mais */ }
}

export function lerSegredo(slug: string): string | null {
  try {
    return sessionStorage.getItem(keySegredo(slug))
  } catch {
    return null
  }
}
