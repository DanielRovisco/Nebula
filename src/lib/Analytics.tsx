import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'

/**
 * Estatísticas de visitas, sem cookies.
 *
 * Não vem nada ligado de origem: sem `VITE_ANALYTICS_SRC` definido no build,
 * este componente não carrega script nenhum e o site não faz um único pedido a
 * terceiros. Serve tanto o Plausible (que usa `data-domain`) como o Umami (que
 * usa `data-website-id`) — define-se o que o serviço escolhido pedir.
 *
 * É de propósito que só funciona com ferramentas sem cookies: sem cookies não
 * há consentimento a pedir, e o site não precisa daquele aviso que toda a gente
 * fecha sem ler. Se algum dia entrar aqui o Google Analytics, passa a ser
 * preciso um banner a sério — e a política de privacidade tem de mudar.
 */
const SRC = import.meta.env.VITE_ANALYTICS_SRC as string | undefined
const DOMAIN = import.meta.env.VITE_ANALYTICS_DOMAIN as string | undefined
const ID = import.meta.env.VITE_ANALYTICS_ID as string | undefined

/**
 * As páginas que não se medem.
 *
 * As de clientes e de casamentos levam no endereço o nome do casal, e nas
 * galerias abertas por link levam também a chave de entrada. Nada disso pode ir
 * parar a um serviço de terceiros. O painel fica de fora por outra razão: somos
 * nós que lá entramos, e contar isso só fazia o site parecer mais visitado.
 */
const PRIVADA = /^\/(admin|galeria|en\/gallery|e|p|casamento)(\/|$)/

const ehPrivado = (endereco: string | undefined) => {
  if (!endereco) return false
  try {
    return PRIVADA.test(new URL(endereco, window.location.origin).pathname)
  } catch {
    return true
  }
}

type Envio = { url?: string; referrer?: string }

/*
  O filtro por onde passa tudo o que o Umami envia.

  Não chega deixar de carregar o script nessas páginas: ele segue a navegação
  dentro do site, e quem entra pela página inicial e abre a galeria levava-o
  consigo. O `referrer` conta pela mesma razão, porque sair da galeria para o
  site mandava o endereço dela como sendo o de onde se veio.
*/
function filtrar(_tipo: string, envio: Envio) {
  if (ehPrivado(envio?.url) || PRIVADA.test(window.location.pathname)) return null
  return ehPrivado(envio?.referrer) ? { ...envio, referrer: '' } : envio
}

export default function Analytics() {
  const { pathname } = useLocation()

  useEffect(() => {
    // Em desenvolvimento não se conta nada: as nossas visitas não são visitas.
    if (!SRC || !import.meta.env.PROD) return
    if (PRIVADA.test(pathname)) return
    if (document.querySelector(`script[src="${SRC}"]`)) return

    ;(window as Window & { nebulaFiltrar?: typeof filtrar }).nebulaFiltrar = filtrar

    const s = document.createElement('script')
    s.src = SRC
    s.defer = true
    if (DOMAIN) s.dataset.domain = DOMAIN
    if (ID) s.dataset.websiteId = ID
    s.dataset.beforeSend = 'nebulaFiltrar'
    s.dataset.excludeSearch = 'true'
    document.head.appendChild(s)
  }, [pathname])

  return null
}
