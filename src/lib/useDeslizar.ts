import { useRef, type TouchEvent } from 'react'

/**
 * Passar fotografias com o dedo.
 *
 * Só conta um gesto de um dedo, comprido e claramente deitado: na dúvida não faz
 * nada, porque mudar de fotografia a quem só queria ampliar é pior do que não
 * responder. Num vídeo também não, que lá o dedo é da barra do leitor.
 */
export function useDeslizar(aoAnterior: () => void, aoSeguinte: () => void) {
  const inicio = useRef<{ x: number; y: number } | null>(null)

  return {
    onTouchStart(e: TouchEvent) {
      const ampliada = (window.visualViewport?.scale ?? 1) > 1.05
      const noVideo = (e.target as Element).closest?.('video')
      inicio.current = e.touches.length === 1 && !ampliada && !noVideo
        ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
        : null
    },
    onTouchEnd(e: TouchEvent) {
      const de = inicio.current
      inicio.current = null
      if (!de || e.touches.length) return
      const dx = e.changedTouches[0].clientX - de.x
      const dy = e.changedTouches[0].clientY - de.y
      if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return
      if (dx > 0) aoAnterior()
      else aoSeguinte()
    },
  }
}
