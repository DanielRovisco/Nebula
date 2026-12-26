import { useEffect, useRef } from 'react'

const ALCANCAVEIS = 'a[href], button:not([disabled]), input, select, textarea, video[controls], [tabindex="0"]'

/**
 * O que uma janela por cima da página deve a quem anda de teclado ou a ouve.
 *
 * O foco entra na janela quando ela abre, dá a volta lá dentro em vez de fugir
 * para a página tapada, e volta ao sítio de onde saiu quando ela fecha. Sem isto,
 * fechar uma fotografia atirava quem usa o teclado para o princípio da galeria.
 *
 * O elemento que recebe a referência precisa de `tabIndex={-1}`.
 */
export function useDialogo<T extends HTMLElement>(aberto: boolean) {
  const ref = useRef<T>(null)

  useEffect(() => {
    const janela = ref.current
    if (!aberto || !janela) return
    const antes = document.activeElement as HTMLElement | null
    janela.focus({ preventScroll: true })

    const aoTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const lista = [...janela.querySelectorAll<HTMLElement>(ALCANCAVEIS)]
      if (!lista.length) return
      const primeiro = lista[0]
      const ultimo = lista[lista.length - 1]
      const aqui = document.activeElement
      if (e.shiftKey && (aqui === primeiro || aqui === janela)) {
        e.preventDefault()
        ultimo.focus()
      } else if (!e.shiftKey && aqui === ultimo) {
        e.preventDefault()
        primeiro.focus()
      }
    }
    janela.addEventListener('keydown', aoTab)
    return () => {
      janela.removeEventListener('keydown', aoTab)
      antes?.focus?.({ preventScroll: true })
    }
  }, [aberto])

  return ref
}
