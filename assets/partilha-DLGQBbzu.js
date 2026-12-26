var e=e=>`nebula-pass-${e}`;function t(t,n){try{sessionStorage.setItem(e(t),n)}catch{}}function n(t){try{return sessionStorage.getItem(e(t))}catch{return null}}function r(e,t,n){return`${e}

Link: ${t}
Password: ${n}`}function i(e,t){return`${e}

Link: ${t}

Abre direto, sem password. Guardem o link: quem o tiver, vê a galeria.`}export{i,n,r,t};