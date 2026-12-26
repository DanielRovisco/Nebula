/**
 * Um sinal que aborta ao fim de um tempo.
 *
 * É o `AbortSignal.timeout`, para os telemóveis que não o têm: num iPhone
 * anterior ao iOS 16 a chamada rebentava, e o convidado via "sem ligação" com a
 * rede toda.
 */
export function prazo(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const c = new AbortController()
  setTimeout(() => c.abort(), ms)
  return c.signal
}
