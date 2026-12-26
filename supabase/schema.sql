-- Esquema das galerias privadas da NEBULA.
-- Correr no Supabase: SQL Editor → New query → colar → Run.
-- É idempotente: pode voltar a correr sem estragar dados existentes.

-- O pgcrypto dá-nos crypt() e gen_salt(). No Supabase já vem instalado no
-- schema `extensions` (não no `public`), por isso não basta pedi-lo: as funções
-- abaixo têm de o procurar lá. Ver o search_path de cada uma.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ─── Tabelas ────────────────────────────────────────────────────────────────

create table if not exists galleries (
  id uuid primary key default gen_random_uuid(),
  -- Aparece no URL: /galeria/<slug>. É o "código" que o cliente recebe.
  slug text not null unique,
  title text not null,
  client_name text,
  -- Mensagem opcional mostrada ao cliente depois de entrar.
  message text,
  -- Caminho no storage da foto usada como capa (opcional).
  cover_path text,
  -- Hash bcrypt. A password em claro nunca é guardada nem sai do servidor.
  password_hash text not null,
  -- Enquanto false, a galeria não abre nem com a password certa.
  published boolean not null default false,
  -- Permite ao cliente descarregar. Se false, só vê.
  download_enabled boolean not null default true,
  -- Depois desta data a galeria deixa de abrir. Null = sem prazo.
  expires_at timestamptz,
  -- Fecha o acesso ao fim de dez tentativas falhadas numa hora. Desliga-se no
  -- painel, por galeria, para se poder testar uma entrega sem ficar trancado.
  lock_attempts boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Para bases criadas antes desta coluna existir.
alter table galleries add column if not exists lock_attempts boolean not null default true;

create table if not exists photos (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references galleries(id) on delete cascade,
  -- Caminho dentro do bucket privado 'galleries'.
  storage_path text not null,
  -- Miniatura gerada no browser durante o upload. Sem isto a grelha teria de
  -- carregar as fotos em tamanho real, e as transformações de imagem do
  -- Supabase só existem nos planos pagos.
  thumb_path text,
  file_name text not null,
  width int,
  height int,
  size_bytes bigint,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

-- ─── Capa, tipografia e vídeos ──────────────────────────────────────────────
-- Aditivo de propósito: quem já correu este ficheiro pode voltar a corrê-lo.

alter table galleries
  -- Foto escolhida como capa. Se for apagada, a galeria fica sem capa em vez
  -- de apontar para o vazio.
  add column if not exists cover_photo_id uuid references photos(id) on delete set null,
  -- Texto centrado sobre a capa. Vazio = usa o título da galeria.
  add column if not exists cover_title text,
  -- 'serif' | 'sans' | 'label'. Ver COVER_FONTS no frontend.
  add column if not exists cover_font text not null default 'serif',
  -- 'white' | 'black' | 'none': qual dos logos aparece na capa.
  add column if not exists logo_variant text not null default 'white',
  /*
    Como é que esta galeria se apresenta ao cliente.

    'data'   — por ordem da hora a que foram tiradas, com os nomes Nebula1,
               Nebula2. É o que vale para quem recebe: a ordem alfabética na
               pasta passa a ser a ordem do dia.
    'origem' — pela ordem em que foram carregadas, com os nomes que vieram da
               máquina.

    Fica guardado na galeria e não só no botão do painel porque é ele que manda
    no momento de publicar: sem isto, escolher "origem" e carregar em publicar
    a seguir voltava a arrumar tudo, e o botão parecia não servir para nada.
  */
  add column if not exists ordem text not null default 'data',
  /*
    A chave que abre a galeria sem password.

    Nula quando a galeria pede password, que é como todas nascem. Quando o
    painel desliga a password, escreve-se aqui um segredo longo e a entrega
    passa a ser um link com ele dentro.

    Porquê um segredo no link e não simplesmente deixar entrar quem conhece o
    endereço: o endereço é o nome do casal. `/galeria/ana-e-tiago` adivinha-se, e
    uma galeria de casamento aberta a quem adivinha o nome não é uma galeria
    privada. Assim continua a haver um segredo, só que é o link que o carrega em
    vez de a pessoa o ter de escrever.
  */
  add column if not exists open_token text;

create unique index if not exists galleries_open_token_idx
  on galleries (open_token) where open_token is not null;

alter table photos
  -- Distingue foto de vídeo sem depender da extensão do nome do ficheiro.
  add column if not exists content_type text,
  -- Quando a fotografia foi tirada, lido do EXIF durante o upload. Permite
  -- ordenar a galeria pela ordem em que o dia aconteceu, em vez de por nomes de
  -- ficheiro que, com duas máquinas, não têm relação nenhuma entre si.
  add column if not exists taken_at timestamptz,
  /*
    Quantos segundos dura, nos vídeos.

    Guarda-se porque sem ela não se sabe o que um vídeo pede à rede: quarenta
    megabytes podem ser vinte segundos a dezassete megabits — que nenhum
    telemóvel aguenta — ou dez minutos a meio megabit, que corre em qualquer
    lado. É o tamanho a dividir pela duração que diz se o vídeo vai encravar, e
    é esse número que o painel mostra a quem o carregou.

    Lida no browser quando se tira o fotograma, que é o momento em que o vídeo
    já está aberto. Fica nula nas fotografias e nos vídeos antigos, até alguém
    lhes mandar fazer a imagem.
  */
  add column if not exists duration_seconds numeric,
  /*
    A cópia leve de um vídeo, e o tipo dela.

    O original de uma câmara anda nos quinze ou vinte megabits por segundo e não
    corre num telemóvel — medido: a 25 Mbps de rede corre, a dez nem arranca. A
    cópia leve é feita no browser de quem carrega, a 720p e dois megabits e meio,
    e é ela que a galeria mostra. O original fica intacto e o cliente escolhe qual
    deles descarrega.

    O tipo guarda-se porque não é sempre o mesmo: sai MP4 com H.264, que é o que
    todos os telemóveis descodificam no hardware, ou WebM quando o browser de
    quem carrega não souber fazer H.264. A galeria dá as duas fontes ao leitor —
    a leve primeiro, o original a seguir — e quem não souber ler a leve cai no
    original sozinho.

    Nulo nos vídeos antigos e em todas as fotografias.
  */
  add column if not exists preview_path text,
  add column if not exists preview_type text,
  /*
    O tamanho da cópia leve, para a galeria o poder dizer antes de descarregar.

    Num vídeo de casamento o original pode ter meio gigabyte e a cópia leve
    vinte megabytes. Quem está ao telemóvel merece saber qual é qual antes de
    escolher, em vez de ficar meia hora à espera sem saber porquê.
  */
  add column if not exists preview_bytes bigint,
  /*
    O nome com que o ficheiro saiu da máquina.

    Existe para se poder voltar atrás. O "ordenar por data e numerar" escreve
    por cima do `file_name` — Nebula1, Nebula2 — e sem guardar o nome de origem
    isso era uma porta de sentido único: ninguém se lembra de que a Nebula7 era
    a DSC_4821.JPG.

    Nulo nas fotografias antigas, e o preenchimento delas está logo a seguir.
  */
  add column if not exists original_name text;

/*
  O nome de origem das fotografias que já cá estavam.

  Duas situações diferentes, e distinguem-se pelo nome actual. Se ele é
  "Nebula<número>", a galeria já foi arrumada e o nome verdadeiro perdeu-se do
  `file_name`; resgata-se do caminho no armazenamento, que é montado como
  `<galeria>/<momento>-<8 letras>-<nome>` e guarda o nome com que o ficheiro
  subiu. Caso contrário, o `file_name` ainda é o original e basta copiá-lo.

  O resgate do caminho não devolve o nome exacto: espaços e acentos foram
  trocados por "_" quando a chave foi montada, para não se poder escapar da
  pasta da galeria. "Primeiro beijo.mp4" volta como "Primeiro_beijo.mp4". É
  menos do que o original e muito mais do que "Nebula7".

  O `where original_name is null` faz disto uma coisa que corre uma vez: este
  ficheiro é aplicado inteiro a cada publicação e não pode ir escrevendo por
  cima do que já lá está.
*/
update photos
   set original_name = case
         when file_name ~ '^Nebula[0-9]+(\.[A-Za-z0-9]+)?$'
           then coalesce(
                  nullif(substring(storage_path from '^[^/]+/[0-9]+-[0-9a-f]{8}-(.+)$'), ''),
                  file_name)
         else file_name
       end
 where original_name is null;

create index if not exists photos_gallery_idx on photos (gallery_id, sort_order);
create index if not exists galleries_slug_idx on galleries (slug);

-- A capa de uma galeria aponta para uma fotografia. Sem índice, apagar uma
-- fotografia obriga a percorrer todas as galerias à procura de quem a usa.
--
-- Este e os outros dois índices de chave estrangeira vão aparecer no linter do
-- Supabase como "índice não usado", e vão continuar a aparecer. Os dois avisos
-- excluem-se: sem o índice queixa-se de chave estrangeira sem índice, com ele
-- queixa-se de índice sem uso. "Sem uso" aqui quer dizer que nenhuma consulta
-- o percorreu, e é verdade — quem se serve dele é a verificação da chave
-- estrangeira ao apagar, que não conta para essa estatística. Ficam, porque o
-- que evitam é uma remoção lenta no dia em que houver muitas fotografias.
create index if not exists galleries_capa_idx on galleries (cover_photo_id);

-- Mantém updated_at fresco em qualquer alteração.
-- `set search_path` fixo: sem isto a função resolve os nomes pelo caminho de
-- quem a chama, e quem consegue criar um esquema seu à frente do public passa a
-- decidir que `now()` é executado. É o aviso de search_path mutável do linter.
create or replace function touch_updated_at() returns trigger
language plpgsql
set search_path = public as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists galleries_touch on galleries;
create trigger galleries_touch before update on galleries
  for each row execute function touch_updated_at();

-- ─── Quem é o admin ─────────────────────────────────────────────────────────
-- As políticas diziam "qualquer conta autenticada pode tudo". Isso só é seguro
-- enquanto ninguém conseguir criar conta: com o registo aberto, qualquer pessoa
-- fazia uma conta e ficava com acesso às galerias dos clientes. Uma definição
-- no painel não é sítio para guardar uma garantia dessas.
--
-- Passa a haver uma lista explícita. Quem não estiver nela está autenticado e
-- não é ninguém.

create table if not exists admins (
  -- Sem chave estrangeira para auth.users de propósito: uma linha órfã aqui é
  -- inofensiva, porque um id que já não existe nunca corresponde a ninguém, e
  -- evita que este script dependa de permissões sobre o esquema de autenticação.
  user_id uuid primary key,
  added_at timestamptz not null default now()
);

alter table admins enable row level security;

-- Cada conta vê a sua linha, e mais nenhuma.
--
-- É esta política que permite ao `is_admin()` abaixo ser uma função normal em
-- vez de uma com privilégios elevados. A primeira versão era `security
-- definer`, e isso valeu-lhe o aviso de função privilegiada ao alcance de
-- quem tem sessão: corrigir um aviso criando outro não é corrigir nada.
--
-- Resolve também o aviso de tabela com RLS e sem políticas: agora tem uma, e
-- diz exactamente o que se quer que diga.
drop policy if exists "cada conta vê a sua linha" on admins;
create policy "cada conta vê a sua linha" on admins
  for select to authenticated using (user_id = (select auth.uid()));

-- Sem `security definer`: a função corre com as permissões de quem a chama, e
-- é a política acima que decide o que ela consegue ver. Quem não for admin não
-- vê linha nenhuma e o `exists` dá falso, que é a resposta certa.
--
-- O `(select auth.uid())` em vez de `auth.uid()` directo é de propósito: assim
-- o Postgres calcula-o uma vez por consulta em vez de uma vez por linha.
--
-- `create or replace` e não `drop` seguido de `create`: as políticas abaixo
-- dependem desta função, e um `drop` numa base que já as tenha rebentava com
-- erro de dependência. O `security invoker` vai escrito de propósito, para a
-- substituição não deixar o modo antigo por engano.
create or replace function is_admin() returns boolean
language sql stable security invoker
set search_path = public as $$
  select exists (select 1 from admins where user_id = (select auth.uid()));
$$;

revoke all on function is_admin() from public, anon;
grant execute on function is_admin() to authenticated;

-- Semeia com as contas que já existem, que hoje são as vossas. Sem isto, correr
-- este script tirava o acesso ao painel a toda a gente, incluindo a vocês.
--
-- Só quando a lista está vazia. Este ficheiro corre em cada publicação, e sem a
-- condição cada uma promovia a admin todas as contas que existissem: a lista
-- deixava de separar fosse quem fosse. Para juntar alguém depois disto:
--   insert into admins (user_id) select id from auth.users where email = '...';
insert into admins (user_id)
  select id from auth.users where not exists (select 1 from admins)
  on conflict do nothing;

-- ─── Row Level Security ─────────────────────────────────────────────────────
-- Ninguém anónimo lê estas tabelas. O cliente nunca fala com elas diretamente:
-- passa sempre pela Edge Function, que corre com a service role e só devolve
-- dados depois de validar a password.

alter table galleries enable row level security;
alter table photos enable row level security;

-- Uma política por tabela, e não duas.
--
-- Havia uma de leitura e outra de escrita, e a de escrita era `for all`, que
-- inclui a leitura. O Postgres avalia todas as políticas permissivas que se
-- apliquem, linha a linha, por isso cada leitura passava por duas verificações
-- que davam exactamente o mesmo resultado. É o aviso de políticas permissivas
-- múltiplas do linter do Supabase, e o desperdício cresce com o número de
-- linhas.
--
-- O `for all` sozinho faz o mesmo: quem está autenticado é o admin, e o admin
-- lê e escreve tudo.
drop policy if exists "admin lê galerias" on galleries;
drop policy if exists "admin escreve galerias" on galleries;
create policy "admin escreve galerias" on galleries
  for all to authenticated using ((select is_admin())) with check ((select is_admin()));

drop policy if exists "admin lê fotos" on photos;
drop policy if exists "admin escreve fotos" on photos;
create policy "admin escreve fotos" on photos
  for all to authenticated using ((select is_admin())) with check ((select is_admin()));

-- ─── Password ───────────────────────────────────────────────────────────────
-- Só o servidor faz hash e verificação. A app nunca recebe o hash: as políticas
-- acima dão select em galleries a utilizadores autenticados, por isso o admin
-- veria a coluna. A view abaixo é o que a app usa, sem o hash.

-- A verificação de admin lá dentro não é redundante com o `grant` abaixo.
--
-- Esta função corre com as permissões de quem a criou, ou seja passa por cima
-- do RLS da tabela: quem a conseguir chamar muda a password de qualquer
-- galeria. O `grant` dá-a a `authenticated`, e `authenticated` é qualquer conta
-- com sessão iniciada. É o aviso do linter sobre funções com privilégios
-- elevadas ao alcance de utilizadores com sessão, e tem razão.
--
-- Com o teste aqui dentro, mesmo que alguém consiga criar conta, chamar isto
-- dá-lhe um erro em vez do controlo das galerias.
--
-- O aviso do linter vai continuar a aparecer, e está correcto na descrição: é
-- mesmo uma função com privilégios elevados que quem tem sessão pode chamar.
-- Não se tira o `security definer` porque ela existe justamente para fazer o
-- que o utilizador não pode fazer sozinho: gerar o hash da password com o
-- pgcrypto sem que o hash passe pelo browser. O que se pode fazer, e está
-- feito, é ela recusar-se a trabalhar para quem não é admin.
create or replace function set_gallery_password(gallery_id uuid, new_password text)
returns void language plpgsql security definer
  set search_path = public, extensions as $$
begin
  if not is_admin() then
    raise exception 'sem permissão para definir a password desta galeria';
  end if;
  update galleries set password_hash = crypt(new_password, gen_salt('bf', 10))
  where id = gallery_id;
end $$;

revoke all on function set_gallery_password(uuid, text) from public, anon;
grant execute on function set_gallery_password(uuid, text) to authenticated;

-- ─── Arrumar a galeria antes de a entregar ─────────────────────────────────
--
-- Põe as fotografias pela hora a que foram tiradas e dá-lhes nomes seguidos:
-- Nebula1, Nebula2, Nebula3. Corre no momento de publicar e no de copiar o link
-- para o cliente, que é o mesmo momento.
--
-- Porquê renomear: o que sai de uma máquina chama-se DSC_4821.JPG ou
-- IMG_0032.HEIC, e é esse nome que o cliente vê e que vai parar à pasta das
-- transferências dele, misturado com o resto da vida. Um nome nosso e seguido
-- diz de onde veio aquilo e mantém a ordem certa quando ele abre a pasta,
-- porque a ordem alfabética passa a ser a ordem da entrega.
--
-- O nome não é o ficheiro: `storage_path` fica como está. Isto só mexe no nome
-- com que a fotografia é mostrada e descarregada, e por isso pode ser corrido
-- vezes sem conta sem mexer em nada no R2. Corrê-lo outra vez sem nada ter
-- mudado dá exactamente o mesmo resultado.
--
-- A data vem do EXIF, lido no browser durante o upload. Quando ela falta, não
-- se inventa: mantém-se a ordem que a galeria já tinha e só se numera. Com
-- menos de duas fotografias datadas não há ordenação nenhuma a fazer — uma data
-- isolada no meio de quarenta ficheiros sem data não ordena coisa nenhuma e só
-- baralhava uma ordem escolhida à mão.
--
-- Sem `security definer`, de propósito. Esta função não precisa de poderes que
-- quem a chama não tenha: a política da tabela já deixa o administrador mexer
-- nas fotografias e nega a toda a gente o resto. O `is_admin()` aqui em baixo é
-- para dar uma resposta franca a quem não pode, em vez de o deixar mexer em
-- zero linhas e sair convencido de que correu bem.
create or replace function arrumar_galeria(p_gallery uuid, p_prefixo text default 'Nebula')
returns integer
language plpgsql
set search_path = public, extensions
as $$
declare
  com_data integer;
  mexidas integer;
begin
  if not is_admin() then
    raise exception 'sem permissão para arrumar esta galeria';
  end if;

  select count(*) filter (where taken_at is not null)
    into com_data
    from photos where gallery_id = p_gallery;

  with ordenadas as (
    select id,
           row_number() over (
             order by
               -- Sem data vai para o fim, e não para o princípio do dia.
               case when com_data >= 2 then (taken_at is null) else false end,
               case when com_data >= 2 then taken_at else null end,
               -- Critérios de desempate, por esta ordem: a ordem que já tinha,
               -- quando entrou, e o nome. Sem eles, duas fotografias com a
               -- mesma data ao segundo podiam trocar de lugar entre corridas, e
               -- a numeração deixava de ser estável.
               sort_order,
               created_at,
               file_name
           ) as posicao
      from photos
     where gallery_id = p_gallery
  )
  update photos p
     set sort_order = o.posicao - 1,
         -- Guarda-se o nome de origem antes de escrever por cima dele, para o
         -- `repor_galeria` ter por onde voltar. Só da primeira vez: à segunda
         -- passagem o `file_name` já é "Nebula7" e guardá-lo seria apagar o
         -- original com uma cópia de si mesmo errada.
         original_name = coalesce(p.original_name, p.file_name),
         -- A extensão vem do nome actual: é ela que diz ao sistema do cliente
         -- com que programa abrir o ficheiro, e um JPG chamado "Nebula3" sem
         -- mais nada é um ficheiro que não abre com dois cliques.
         --
         -- Em minúsculas, porque metade das máquinas escreve .JPG e a outra
         -- metade .jpg, e uma pasta com as duas coisas é exactamente o que isto
         -- vem arrumar. Nenhum sistema se importa com a diferença.
         file_name = p_prefixo || o.posicao
           || coalesce('.' || lower(nullif(substring(p.file_name from '\.([A-Za-z0-9]{1,8})$'), '')), '')
    from ordenadas o
   where o.id = p.id;

  get diagnostics mexidas = row_count;

  update galleries set ordem = 'data' where id = p_gallery;
  return mexidas;
end $$;

revoke all on function arrumar_galeria(uuid, text) from public, anon;
grant execute on function arrumar_galeria(uuid, text) to authenticated;

-- ─── E o caminho de volta ──────────────────────────────────────────────────
--
-- Repõe a galeria como ela estava antes de ser arrumada: pela ordem em que os
-- ficheiros foram carregados e com os nomes que vieram da máquina.
--
-- Existe porque arrumar não pode ser uma porta de sentido único. Ninguém se
-- lembra de que a Nebula7 era a DSC_4821.JPG, e uma decisão que não se pode
-- desfazer é uma decisão que se toma com medo.
--
-- A ordem vem do `created_at`, que é o momento em que cada linha entrou, ou
-- seja a ordem do upload. O nome vem do `original_name`; quando ele falta,
-- resgata-se do caminho no armazenamento, que guarda o nome com que o ficheiro
-- subiu (com espaços e acentos trocados por "_").
create or replace function repor_galeria(p_gallery uuid)
returns integer
language plpgsql
set search_path = public, extensions
as $$
declare
  mexidas integer;
begin
  if not is_admin() then
    raise exception 'sem permissão para repor esta galeria';
  end if;

  with ordenadas as (
    select id,
           -- O caminho desempata: começa pelo momento em milissegundos em que
           -- a chave foi pedida, por isso ordena na mesma direcção do tempo.
           row_number() over (order by created_at, storage_path) as posicao
      from photos
     where gallery_id = p_gallery
  )
  update photos p
     set sort_order = o.posicao - 1,
         file_name = coalesce(
           p.original_name,
           nullif(substring(p.storage_path from '^[^/]+/[0-9]+-[0-9a-f]{8}-(.+)$'), ''),
           p.file_name)
    from ordenadas o
   where o.id = p.id;

  get diagnostics mexidas = row_count;

  update galleries set ordem = 'origem' where id = p_gallery;
  return mexidas;
end $$;

revoke all on function repor_galeria(uuid) from public, anon;
grant execute on function repor_galeria(uuid) to authenticated;

-- `security_invoker = true` e não o comportamento por omissão do Postgres.
--
-- Sem isto, a view corre com as permissões de quem a criou e não com as de quem
-- a consulta, ou seja passa por cima do RLS da tabela galleries. E como o
-- PostgREST dá acesso por omissão ao que está em `public`, qualquer visitante
-- anónimo podia ler por aqui o que a política da tabela lhe nega: o nome, o
-- título e o código de todas as galerias de clientes. A password não, que essa
-- nem sequer está na view — mas os nomes dos clientes são dados deles, e o
-- código é metade do link privado que lhes mandámos.
--
-- Com `security_invoker`, a view volta a respeitar as políticas da tabela: o
-- admin autenticado lê tudo, como já lia, e o anónimo não lê nada. O revoke
-- abaixo é redundante com isso e fica na mesma, porque uma defesa que depende
-- de um único sinalizador é uma defesa a uma falha de distância.
drop view if exists galleries_admin;
create view galleries_admin with (security_invoker = true) as
  select id, slug, title, client_name, message, cover_path, cover_photo_id,
         cover_title, cover_font, logo_variant, published, download_enabled,
         lock_attempts, expires_at, ordem, open_token, created_at, updated_at
  from galleries;

revoke all on galleries_admin from anon;
grant select on galleries_admin to authenticated;

-- ─── Verificação de acesso do cliente ──────────────────────────────────────
-- Só a Edge Function (service role) pode chamar isto. Devolve a galeria apenas
-- se estiver publicada, dentro do prazo e a password bater certo. A comparação
-- é feita pelo crypt() do Postgres, e o hash nunca sai da base de dados.

create table if not exists access_attempts (
  id bigserial primary key,
  slug text not null,
  ok boolean not null,
  at timestamptz not null default now()
);

create index if not exists access_attempts_idx on access_attempts (slug, at desc);

-- RLS ligado e sem políticas nenhumas, de propósito: assim ninguém lê nem
-- escreve esta tabela pelo PostgREST, nem anónimo nem autenticado. Quem lhe
-- toca é a Edge Function, que corre com a service role e passa por cima do RLS.
-- O linter assinala isto como informação, não como problema, e é o que se quer.
alter table access_attempts enable row level security;

-- CREATE OR REPLACE não muda o tipo de retorno: para acrescentar colunas é
-- preciso apagar a função primeiro.
drop function if exists verify_gallery_password(text, text);

create function verify_gallery_password(p_slug text, p_password text)
returns table (
  id uuid,
  slug text,
  title text,
  client_name text,
  message text,
  download_enabled boolean,
  cover_photo_id uuid,
  cover_title text,
  cover_font text,
  logo_variant text,
  -- Vai para o cliente para a galeria poder avisar até quando está disponível.
  expires_at timestamptz
) language plpgsql security definer
  set search_path = public, extensions as $$
declare
  recent_failures int;
  travar boolean;
  -- Falhas na última hora que fecham o acesso, mesmo com a password certa.
  -- A defesa a sério é o comprimento da password gerada; isto é o segundo
  -- cadeado, para quem anda a adivinhar desistir depressa.
  max_falhas constant int := 10;
begin
  /*
    O travão liga-se e desliga-se por galeria, no painel. Serve para testar
    uma entrega sem ficar fechado à décima tentativa.

    Um slug que não existe é tratado como se tivesse travão: senão, a
    diferença entre bloquear e não bloquear dizia a quem está do lado de fora
    se a galeria existe.
  */
  select g.lock_attempts into travar
  from galleries g where lower(g.slug) = lower(p_slug);

  if coalesce(travar, true) then
    select count(*) into recent_failures
    from access_attempts a
    where lower(a.slug) = lower(p_slug) and not a.ok and a.at > now() - interval '1 hour';

    if recent_failures >= max_falhas then
      insert into access_attempts (slug, ok) values (p_slug, false);
      return;
    end if;
  end if;

  return query
  select g.id, g.slug, g.title, g.client_name, g.message, g.download_enabled,
         g.cover_photo_id, g.cover_title, g.cover_font, g.logo_variant,
         g.expires_at
  from galleries g
  -- Comparação sem distinguir maiúsculas: o código chega em minúsculas do
  -- lado do cliente, e houve galerias gravadas com maiúsculas por o editor do
  -- painel não as limpar. Sem isto, uma galeria dessas recusava a password
  -- certa e não havia como a abrir sem mexer na base de dados.
  where lower(g.slug) = lower(p_slug)
    and g.published = true
    and (g.expires_at is null or g.expires_at > now())
    and g.password_hash = crypt(p_password, g.password_hash);

  insert into access_attempts (slug, ok) values (p_slug, found);
end $$;

revoke all on function verify_gallery_password(text, text) from public, anon, authenticated;

-- ─── Entrar sem password ────────────────────────────────────────────────────
--
-- A mesma coisa que a função acima, para as galerias que o painel abriu só com
-- o link. O que autoriza deixa de ser o que a pessoa escreve e passa a ser o
-- segredo que o link traz.
--
-- Devolve exactamente as mesmas colunas, e aplica exactamente as mesmas regras
-- de publicação e de prazo. A única coisa que muda é como se prova quem entra.
--
-- Sem o travão das dez tentativas, e isto é de propósito. O travão existe para
-- quem anda a adivinhar uma password de dez caracteres; adivinhar este segredo
-- é procurar entre 2^144 hipóteses, o que não acontece. Mantê-lo aqui seria dar
-- a qualquer pessoa com o link uma maneira de trancar a galeria do casal: bastava
-- pedi-la dez vezes com o segredo trocado.
create or replace function verify_gallery_open(p_slug text, p_token text)
returns table (
  id uuid,
  slug text,
  title text,
  client_name text,
  message text,
  download_enabled boolean,
  cover_photo_id uuid,
  cover_title text,
  cover_font text,
  logo_variant text,
  expires_at timestamptz
) language plpgsql security definer
  set search_path = public, extensions as $$
begin
  -- Um segredo curto de mais nunca é válido, mesmo que calhasse estar gravado
  -- numa linha: protege contra uma coluna preenchida à mão com um valor fraco.
  if length(coalesce(p_token, '')) < 20 then
    return;
  end if;

  return query
  select g.id, g.slug, g.title, g.client_name, g.message, g.download_enabled,
         g.cover_photo_id, g.cover_title, g.cover_font, g.logo_variant,
         g.expires_at
  from galleries g
  where lower(g.slug) = lower(p_slug)
    and g.published = true
    and (g.expires_at is null or g.expires_at > now())
    and g.open_token is not null
    and g.open_token = p_token;

  insert into access_attempts (slug, ok) values (p_slug, found);
end $$;

revoke all on function verify_gallery_open(text, text) from public, anon, authenticated;
grant execute on function verify_gallery_open(text, text) to service_role;

/*
  Ligar e desligar a entrada sem password.

  Vive na base de dados e não no painel porque é aqui que está o gerador de
  aleatório a sério. Dezoito bytes em base64 dão vinte e quatro caracteres; em
  URL seguro, porque isto vai dentro de um endereço que o cliente recebe por
  mensagem e que tem de sobreviver a ser copiado.

  Ligar duas vezes gera um segredo novo, e isso é a maneira de retirar o acesso
  a um link que já saiu de casa.
*/
create or replace function definir_acesso_livre(p_gallery uuid, p_ligar boolean)
returns text
language plpgsql
set search_path = public, extensions
as $$
declare
  novo text;
begin
  if not is_admin() then
    raise exception 'sem permissão para mudar o acesso desta galeria';
  end if;

  if not p_ligar then
    update galleries set open_token = null where id = p_gallery;
    return null;
  end if;

  novo := translate(encode(gen_random_bytes(18), 'base64'), '+/=', '-_');
  update galleries set open_token = novo where id = p_gallery;
  return novo;
end $$;

revoke all on function definir_acesso_livre(uuid, boolean) from public, anon;
grant execute on function definir_acesso_livre(uuid, boolean) to authenticated;
grant execute on function verify_gallery_password(text, text) to service_role;

-- ─── Registo de atividade ───────────────────────────────────────────────────
-- O que o cliente fez na galeria dele. Serve para o fotógrafo saber se a
-- entrega foi vista e descarregada, não para perfilar ninguém: guarda-se o
-- que aconteceu e quando, e mais nada.

create table if not exists gallery_events (
  id bigserial primary key,
  gallery_id uuid not null references galleries(id) on delete cascade,
  -- 'open' | 'download_all' | 'download_one' | 'download_favorites'
  kind text not null check (kind in ('open', 'download_all', 'download_one')),
  -- Nome legível do ficheiro, para o registo continuar a fazer sentido mesmo
  -- depois de a foto ser apagada.
  file_name text,
  photo_id uuid,
  at timestamptz not null default now()
);

create index if not exists gallery_events_idx on gallery_events (gallery_id, at desc);

-- O download só das escolhidas é posterior à criação da tabela: quem já correu
-- este ficheiro tem a restrição antiga, que recusaria o tipo novo. Recriá-la é
-- a forma de este ficheiro continuar a poder ser corrido de novo sem estragar
-- nada.
alter table gallery_events drop constraint if exists gallery_events_kind_check;
alter table gallery_events add constraint gallery_events_kind_check
  check (kind in ('open', 'download_all', 'download_one', 'download_favorites'));

alter table gallery_events enable row level security;

drop policy if exists "admin lê eventos" on gallery_events;
create policy "admin lê eventos" on gallery_events
  for select to authenticated using ((select is_admin()));

-- Ninguém escreve aqui a partir do browser: os eventos entram pela Edge
-- Function, que exige o comprovativo de acesso emitido depois da password.

-- ─── Favoritas do cliente ───────────────────────────────────────────────────
-- O cliente marca as fotografias que quer (para o álbum, para ampliar, para o
-- que for) e nós vemos a lista no painel. É a alternativa a receber por email
-- uma lista de nomes de ficheiro.
--
-- Não há utilizadores nas galerias: quem entrou com a password é "o cliente".
-- Por isso a marca é da galeria, não de uma pessoa: a chave primária impede a
-- mesma fotografia de ser marcada duas vezes.

create table if not exists gallery_favorites (
  gallery_id uuid not null references galleries(id) on delete cascade,
  photo_id uuid not null references photos(id) on delete cascade,
  at timestamptz not null default now(),
  primary key (gallery_id, photo_id)
);

create index if not exists gallery_favorites_idx on gallery_favorites (gallery_id);

-- Pela mesma razão: apagar uma fotografia procura as favoritas que lhe apontam.
create index if not exists gallery_favorites_foto_idx on gallery_favorites (photo_id);

alter table gallery_favorites enable row level security;

drop policy if exists "admin lê favoritas" on gallery_favorites;
create policy "admin lê favoritas" on gallery_favorites
  for select to authenticated using ((select is_admin()));

-- Tal como nos eventos, a escrita é exclusiva da Edge Function com o
-- comprovativo de acesso. Do browser, sem sessão, não se marca nada.

-- ─── Conteúdo do site ───────────────────────────────────────────────────────
-- Ao contrário das galerias de cliente, isto é público: o site lê-o sem estar
-- autenticado. Só o admin escreve.
--
-- As imagens do portfólio vivem num bucket R2 PÚBLICO (separado do privado das
-- galerias). Uma página pública não pode depender de URLs assinados, que
-- expiram e não são cacheáveis nem indexáveis.

create table if not exists site_categories (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  label text not null,
  sort_order int not null default 0
);

create table if not exists site_photos (
  id uuid primary key default gen_random_uuid(),
  category_id uuid references site_categories(id) on delete set null,
  -- Chave no bucket público. O URL é <VITE_R2_PUBLIC_URL>/<storage_key>.
  storage_key text not null,
  thumb_key text,
  -- Texto alternativo: numa página pública é acessibilidade e é SEO.
  alt text not null default '',
  width int,
  height int,
  -- Fotos altas ocupam duas linhas na grelha, como no portfólio atual.
  tall boolean not null default false,
  -- Tipo do ficheiro. É por aqui que se sabe que é vídeo: a extensão no nome
  -- mente com facilidade, e o portfólio passa a aceitar os dois.
  content_type text,
  -- Recorte da miniatura: um `object-position` de CSS, "50% 50%" ao centro.
  -- Na grelha do site a fotografia é cortada para caber, e o que interessa
  -- raramente está no meio, e uma cara a dois terços da altura desaparecia.
  pos text not null default '50% 50%',
  sort_order int not null default 0,
  published boolean not null default true,
  created_at timestamptz not null default now()
);

-- Para bases criadas antes desta coluna existir: o `create table if not exists`
-- acima não toca numa tabela que já exista, por isso a coluna entra aqui.
alter table site_photos add column if not exists pos text not null default '50% 50%';
alter table site_photos add column if not exists content_type text;


create index if not exists site_photos_idx on site_photos (sort_order);

-- Índice na chave estrangeira. Sem ele, apagar uma categoria obriga o Postgres
-- a percorrer a tabela toda das fotografias para ver quais lhe apontam.
create index if not exists site_photos_categoria_idx on site_photos (category_id);

-- Testemunhos de clientes. Escritos à mão no painel a partir do que os clientes
-- nos enviam. Não há recolha automática, e é de propósito: um testemunho que
-- ninguém verificou vale menos do que nenhum.
create table if not exists site_testimonials (
  id uuid primary key default gen_random_uuid(),
  -- Quem assina. Nomes próprios chegam ("Ana & Miguel").
  author text not null,
  -- Contexto: "Casamento na Quinta do Sanguinhal, setembro de 2026".
  context text not null default '',
  quote text not null,
  sort_order int not null default 0,
  -- Permite preparar um testemunho e só o mostrar quando o cliente autorizar.
  published boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists site_testimonials_idx on site_testimonials (sort_order);

alter table site_categories enable row level security;
alter table site_photos enable row level security;
alter table site_testimonials enable row level security;

-- Leitura pública: é isto que o site mostra a quem o visita.
-- Leitura pública só para o `anon`, e não também para o `authenticated`.
--
-- Quem está autenticado é o admin, e já lê por via da política de escrita, que
-- é `for all`. Ter as duas a aplicar-se a ele fazia cada leitura do painel
-- passar por duas verificações com o mesmo resultado — o aviso de políticas
-- permissivas múltiplas.
--
-- E há uma diferença que importa: as políticas públicas de fotos e testemunhos
-- filtram por `published`, a de escrita não. É a de escrita que dá ao painel a
-- visão do que ainda não está publicado, e é isso que ele precisa de mostrar.
drop policy if exists "todos leem categorias" on site_categories;
create policy "todos leem categorias" on site_categories
  for select to anon using (true);

drop policy if exists "todos leem fotos do site" on site_photos;
create policy "todos leem fotos do site" on site_photos
  for select to anon using (published);

drop policy if exists "todos leem testemunhos" on site_testimonials;
create policy "todos leem testemunhos" on site_testimonials
  for select to anon using (published);

-- Escrita só para quem fez login no painel.
drop policy if exists "admin escreve categorias" on site_categories;
create policy "admin escreve categorias" on site_categories
  for all to authenticated using ((select is_admin())) with check ((select is_admin()));

drop policy if exists "admin escreve fotos do site" on site_photos;
create policy "admin escreve fotos do site" on site_photos
  for all to authenticated using ((select is_admin())) with check ((select is_admin()));

-- Capa de cada serviço na página de serviços.
--
-- Uma linha por serviço, com o serviço a servir de chave: são quatro, são
-- fixos, e são nomeados no código. Uma tabela com id próprio e uma coluna a
-- dizer a que serviço pertence permitiria duas capas para o mesmo serviço, e
-- depois havia que escolher uma. Assim é impossível por construção.
--
-- Sem linha, a página usa a fotografia que vem no repositório. Mudar a capa é
-- acrescentar uma linha; repor a original é apagá-la.
create table if not exists site_service_covers (
  -- 'casamentos', 'maternidade', 'retratos', 'eventos', e ainda 'hero' para a
  -- fotografia de entrada da página inicial. Ver src/lib/servicosCapas.ts.
  --
  -- O 'hero' não é um serviço e o nome da tabela fica a dever-lhe. Entrou aqui
  -- em vez de numa tabela própria porque é exactamente o mesmo problema — uma
  -- fotografia do site que se troca no painel — e uma segunda tabela com as
  -- mesmas quatro colunas e as mesmas duas políticas era duplicação a fingir
  -- de arrumação.
  service_id text primary key,
  -- Chave no bucket público, como em site_photos.
  storage_key text not null,
  alt text not null default '',
  -- Recorte, um `object-position` do CSS. A capa é cortada para caber em 3:4 e
  -- o que interessa raramente está ao centro.
  pos text not null default '50% 50%',
  updated_at timestamptz not null default now()
);

/*
  Tamanhos intermédios das fotografias carregadas pelo painel.

  Uma fotografia carregada tinha um ficheiro só, e isso chegava enquanto ela era
  reduzida a 1600 pixels. Ao subi-la para 2400 — para a fotografia de entrada
  deixar de ser esticada num ecrã de retina — passou a ser o telemóvel a
  descarregar o ficheiro do portátil, num sítio onde ele ocupa o ecrã todo. Era
  arranjar a nitidez de uns pagando-a com o tempo de espera de outros.

  Com o intermédio, cada um leva o que precisa: o `srcset` oferece os dois e é o
  browser que escolhe. A largura do intermédio não se guarda porque não é
  preciso — ele é sempre metade do maior, e o `width` chega para a deduzir.

  Só nas capas, e não nas fotografias do portefólio. Lá o problema não existe: a
  grelha já usa a miniatura de 640, e a janela em ecrã cheio é para ver grande,
  que é precisamente quando o ficheiro grande faz sentido. Uma coluna que
  ninguém lê é pior do que coluna nenhuma.

  Nulo nas linhas antigas, e por isso tudo o que lê isto tem de aguentar a
  ausência: quem carregou uma capa antes desta coluna existir continua a ter uma
  só, e continua a funcionar.
*/
alter table site_service_covers add column if not exists medium_key text;

-- A capa não guardava dimensões nenhumas. Sem a largura não há descritor para
-- pôr no `srcset`, e sem descritor o browser não sabe escolher.
alter table site_service_covers add column if not exists width int;
alter table site_service_covers add column if not exists height int;


alter table site_service_covers enable row level security;

drop policy if exists "todos leem capas dos servicos" on site_service_covers;
create policy "todos leem capas dos servicos" on site_service_covers
  for select to anon using (true);

drop policy if exists "admin escreve capas dos servicos" on site_service_covers;
create policy "admin escreve capas dos servicos" on site_service_covers
  for all to authenticated using ((select is_admin())) with check ((select is_admin()));

drop policy if exists "admin escreve testemunhos" on site_testimonials;
create policy "admin escreve testemunhos" on site_testimonials
  for all to authenticated using ((select is_admin())) with check ((select is_admin()));

-- ─── Histórias ──────────────────────────────────────────────────────────────
--
-- Um casamento contado do princípio ao fim, em vez de fotografias soltas numa
-- grelha. O portfólio mostra que sabemos fotografar; uma história mostra como é
-- estar connosco um dia inteiro, e é isso que faz alguém escrever.
--
-- Vive no painel como tudo o resto do site: escreve-se, carregam-se as
-- fotografias, publica-se. Não se mexe em código para contar mais uma.
create table if not exists site_stories (
  id uuid primary key default gen_random_uuid(),
  -- O que vai no endereço: /historias/ana-e-tiago.
  slug text not null unique,
  title text not null,
  -- O que aparece por baixo do título na capa. Normalmente o sítio e o mês.
  subtitle text,
  event_date date,
  -- Parágrafo de abertura, escrito por nós.
  intro text,
  -- A frase dos noivos e quem a assina. Vazio esconde o bloco inteiro: vale
  -- mais não haver citação nenhuma do que uma inventada por nós.
  quote text,
  quote_author text,
  -- A capa, no bucket público, com os mesmos três tamanhos das outras imagens
  -- do site. O `pos` é o recorte, porque numa capa que ocupa o ecrã todo o que
  -- interessa quase nunca está no meio.
  cover_key text,
  cover_medium_key text,
  cover_width int,
  cover_height int,
  cover_pos text not null default '50% 50%',
  -- Enquanto false, a história existe só para nós. É assim que se escreve uma
  -- ao longo de uma semana sem a mostrar a meio.
  published boolean not null default false,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

/*
  Os blocos: a história pela ordem em que se lê.

  Dois tipos, e chegam. Uma fotografia, com a largura que ela merece, ou um
  parágrafo. A alternância entre os dois é o que separa um artigo de uma grelha.

  A largura é a única decisão de desenho que fica do lado de quem escreve, e é
  de propósito: três valores que se percebem sem explicação ("cheia", "grande",
  "lado a lado") em vez de uma folha de estilos aberta ao engano. Dois blocos
  "lado a lado" seguidos ficam lado a lado; um sozinho fica centrado.
*/
create table if not exists site_story_blocks (
  id uuid primary key default gen_random_uuid(),
  story_id uuid not null references site_stories(id) on delete cascade,
  kind text not null default 'foto',
  storage_key text,
  medium_key text,
  thumb_key text,
  width int,
  height int,
  content_type text,
  pos text not null default '50% 50%',
  alt text not null default '',
  texto text,
  largura text not null default 'grande',
  sort_order int not null default 0
);

create index if not exists site_stories_idx on site_stories (sort_order);
create index if not exists site_story_blocks_idx on site_story_blocks (story_id, sort_order);

alter table site_stories enable row level security;
alter table site_story_blocks enable row level security;

/*
  Duas políticas e não uma, separadas por papel.

  A tentação era uma só, com `published or is_admin()`. Não serve: o `is_admin()`
  não está ao alcance do anónimo, e bastava a ordem de avaliação mudar para um
  visitante receber "permissão negada" numa página pública por causa de uma
  história que nem lhe diz respeito. Separadas, o anónimo nunca lá chega.
*/
drop policy if exists "todos leem historias publicadas" on site_stories;
drop policy if exists "anon le historias publicadas" on site_stories;
create policy "anon le historias publicadas" on site_stories
  for select to anon using (published);

drop policy if exists "admin le todas as historias" on site_stories;
create policy "admin le todas as historias" on site_stories
  for select to authenticated using (published or (select is_admin()));

/*
  Um bloco só é público se a história dele o for.

  Sem este `exists`, bastava pedir a tabela dos blocos ao PostgREST para ler
  uma história por publicar: o texto, as fotografias e tudo. As fotografias
  estão num bucket público e quem souber a chave chega lá, mas saber a chave é
  precisamente o que isto não entrega.
*/
drop policy if exists "todos leem blocos publicados" on site_story_blocks;
drop policy if exists "anon le blocos publicados" on site_story_blocks;
create policy "anon le blocos publicados" on site_story_blocks
  for select to anon using (
    exists (select 1 from site_stories h where h.id = story_id and h.published)
  );

drop policy if exists "admin le todos os blocos" on site_story_blocks;
create policy "admin le todos os blocos" on site_story_blocks
  for select to authenticated using (
    exists (
      select 1 from site_stories h
       where h.id = story_id and (h.published or (select is_admin()))
    )
  );

drop policy if exists "admin escreve historias" on site_stories;
create policy "admin escreve historias" on site_stories
  for all to authenticated using ((select is_admin())) with check ((select is_admin()));

drop policy if exists "admin escreve blocos" on site_story_blocks;
create policy "admin escreve blocos" on site_story_blocks
  for all to authenticated using ((select is_admin())) with check ((select is_admin()));

-- Categorias de arranque, iguais às que o site já mostra.
insert into site_categories (slug, label, sort_order) values
  ('casamentos', 'Casamentos', 1),
  ('maternidade', 'Maternidade', 2),
  ('eventos', 'Eventos', 3)
on conflict (slug) do nothing;

-- ─── Storage ────────────────────────────────────────────────────────────────
-- As fotografias NÃO vivem no Supabase: vivem num bucket privado do
-- Cloudflare R2, que tem 10 GB gratuitos e não cobra tráfego de saída, e o
-- tráfego é o custo real quando o produto é clientes a descarregar galerias.
--
-- O Supabase fica com a base de dados, a autenticação e as Edge Functions,
-- que cabem de sobra no plano gratuito. Não há bucket nem políticas de storage
-- para criar aqui; o acesso ao R2 é feito com URLs pré-assinados emitidos pelas
-- funções, com as credenciais guardadas nos secrets.
--
-- As colunas storage_path e thumb_path guardam a chave do objeto no R2.


-- ═══════════════════════════════════════════════════════════════════════════
-- PARTILHA DE FOTOS DE CASAMENTO
-- ═══════════════════════════════════════════════════════════════════════════
--
-- Módulo diferente do das galerias. As galerias entregam o trabalho do
-- fotógrafo ao cliente; isto recolhe o que os convidados fotografaram e
-- devolve-o ao casal. O sentido é o oposto, as regras de acesso são outras, e
-- por isso são tabelas próprias em vez de reaproveitar `galleries`.

create table if not exists events (
  id uuid primary key default gen_random_uuid(),
  -- Vai no link e no QR code: /e/joana-e-miguel-2026
  slug text not null unique,
  couple_name text not null,
  event_date date not null,

  /*
    Quando as fotografias passam a ser visíveis. Nulo é "logo".

    Até essa hora ficam guardadas e invisíveis para toda a gente, incluindo o
    casal, se for isso que eles quiserem. É a diferença entre ver o casamento a
    acontecer e ter a surpresa na manhã seguinte, e é escolha deles.
  */
  reveal_at timestamptz,

  -- Até quando se pode carregar. Por omissão 90 dias depois do casamento: quem
  -- filmou a festa só se lembra de despejar o telemóvel semanas depois.
  upload_window_ends_at timestamptz not null,

  /*
    Até quando se guarda. Nulo é "para sempre".

    Existe para a decisão de retenção poder ser tomada mais tarde sem mexer no
    esquema. Nada apaga nada por causa deste campo: quando houver política de
    retenção, ela avisa primeiro e apaga depois, e nunca em silêncio.
  */
  retain_until timestamptz,

  -- Os convidados veem o que os outros carregaram, ou só o que carregaram eles.
  guests_see_gallery boolean not null default true,

  /*
    Os convidados podem levar as fotografias e os vídeos, ou só vê-los.

    Ligado por omissão, porque é o que as pessoas esperam de uma galeria onde
    elas próprias puseram coisas: metade do que lá está foi tirado por elas, e
    quem tira uma fotografia num casamento conta poder ficar com ela.

    Fica no esquema e não numa opinião do browser porque é uma decisão do casal
    sobre fotografias de pessoas, e o que decide quem pode levar o quê não pode
    viver num sítio onde se muda abrindo as ferramentas do browser.
  */
  guests_can_download boolean not null default true,

  /*
    Com moderação, o que chega fica pendente e só aparece depois de o casal
    aprovar. Desligada por omissão: obrigar a aprovar centenas de fotografias
    para elas aparecerem é o género de trabalho que ninguém faz, e a galeria
    ficava vazia.
  */
  moderation boolean not null default false,

  -- Tectos contra abuso. Quem tiver o link pode escrever no nosso bucket sem
  -- conta nenhuma, e é quem paga o armazenamento que tem de pôr o limite.
  max_file_bytes bigint not null default 524288000,        -- 500 MB
  max_total_bytes bigint not null default 214748364800,    -- 200 GB
  bytes_used bigint not null default 0,

  /*
    A frase que o convidado lê ao abrir a página.

    Tem um texto de omissão que serve à maioria dos casamentos, e os noivos
    podem trocá-lo pelo deles no painel. É a única parte da página que fala com
    a voz do casal, e por isso é a única que faz sentido eles poderem escrever.
  */
  welcome_message text not null
    default 'Queremos ver o nosso dia pelos olhos daqueles que mais gostamos! Partilha o teu olhar 🤍',

  /*
    Segredo que autoriza o download em bloco.

    O slug não serve para isto: está impresso em todas as mesas do casamento,
    de propósito, para os convidados o lerem. Sem um segundo segredo, quem
    lesse o código QR podia descarregar o casamento inteiro, e o que era um
    convite a deixar fotografias passava a ser um convite a levá-las todas.

    Vive numa coluna e não num JWT porque o download é um link que o browser
    segue: não há sítio onde pôr um cabeçalho.
  */
  download_token text not null default encode(gen_random_bytes(24), 'hex'),

  owner_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Para quem já tinha corrido a versão anterior deste ficheiro.
alter table events add column if not exists download_token text not null
  default encode(gen_random_bytes(24), 'hex');
alter table events add column if not exists guests_can_download boolean not null default true;
alter table events add column if not exists welcome_message text not null
  default 'Queremos ver o nosso dia pelos olhos daqueles que mais gostamos! Partilha o teu olhar 🤍';

create index if not exists events_slug_idx on events (slug);
create index if not exists events_owner_idx on events (owner_id);

create table if not exists event_media (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references events(id) on delete cascade,
  kind text not null check (kind in ('foto', 'video')),
  -- Chaves no bucket privado. O original nunca é recomprimido.
  storage_key text not null,
  thumb_key text,
  -- O nome que o ficheiro tinha no telemóvel. A chave acima leva um carimbo
  -- temporal para não haver colisões; este é o que vai no ZIP entregue ao casal.
  original_name text,
  content_type text,
  size_bytes bigint not null default 0,
  width int,
  height int,
  -- Do EXIF, quando existe. É por aqui que se agrupa por momento do dia.
  taken_at timestamptz,
  -- Texto livre e opcional. Nunca email nem password: pedir conta a um
  -- convidado a meio de uma festa é pedir que não carregue nada.
  uploaded_by_name text,
  status text not null default 'aprovado'
    check (status in ('pendente', 'aprovado', 'escondido')),

  /*
    Segredo do browser que carregou o ficheiro.

    Serve uma coisa só: deixar o convidado apagar o que ele proprio enviou, e
    mais nada. É gerado no browser dele à primeira visita e nunca sai de lá,
    portanto não identifica ninguém e não sobrevive a limpar os dados do site
    — o que é exactamente o que se quer numa página sem contas.

    Sem isto, apagar teria de acreditar no id que o browser mandasse, e o id
    de uma fotografia é a mesma coisa que a permissão para a apagar.
  */
  uploader_key text,

  /*
    Identificador que o browser gera antes de enviar.

    Existe para o mesmo ficheiro não poder entrar duas vezes. O caminho que o
    obrigava era este: o ficheiro sobe, o registo falha por a rede ter piscado,
    e a fila repete tudo do princípio. Do lado do servidor o primeiro registo
    pode ter corrido bem e só a resposta se ter perdido, e o casamento ficava
    com a mesma fotografia duas vezes.

    Com isto, repetir o registo do mesmo envio é uma operação sem efeito.
  */
  client_id text,

  /*
    Quando foi mandada para o lixo. Nulo é "está lá".

    Apagar não apaga: marca. É a rede de segurança desta coisa toda, e existe
    porque o que está aqui não se pode recuperar de mais lado nenhum. Um dedo
    torto num telemóvel, ou um convidado que se enganou na fotografia, não podem
    ser a última palavra sobre uma fotografia de casamento.

    O ficheiro continua no R2. Quem o quiser mesmo fora dali fá-lo pelo painel,
    de propósito, num sítio onde se vê o que se está a apagar.
  */
  deleted_at timestamptz,

  created_at timestamptz not null default now()
);

-- Para quem já tinha corrido a versão anterior deste ficheiro.
alter table event_media add column if not exists uploader_key text;
alter table event_media add column if not exists client_id text;
alter table event_media add column if not exists deleted_at timestamptz;

-- Um ficheiro, uma linha. Sem isto, um convidado registava como seu o ficheiro
-- de outro, mandava-o para o lixo, e quando os noivos esvaziassem o lixo ia-se o
-- original de outra pessoa.
create unique index if not exists event_media_chave_idx on event_media (storage_key);

create index if not exists event_media_uploader_idx
  on event_media (event_id, uploader_key);

/*
  Um envio, uma linha. O índice é parcial porque `client_id` é nulo nas linhas
  criadas antes disto existir, e num índice único vários nulos não colidem.
*/
create unique index if not exists event_media_client_idx
  on event_media (event_id, client_id) where client_id is not null;

-- Quase todas as leituras querem só o que não está no lixo.
create index if not exists event_media_vivas_idx
  on event_media (event_id, created_at desc) where deleted_at is null;

/*
  O slug não muda. Nunca.

  Assim que um evento existe, o seu endereço pode já estar impresso num código
  QR em cima de sessenta mesas. Mudá-lo não é editar um campo: é transformar
  esses sessenta papéis em papéis que não levam a lado nenhum, no dia em que
  ninguém os pode reimprimir.

  A regra vive aqui e não no painel porque um painel é uma opinião e isto é uma
  garantia: nem uma alteração futura ao código, nem alguém a mexer com a chave
  de serviço, nem um engano no SQL Editor conseguem mudá-lo. O mesmo para o
  evento a que uma fotografia pertence.
*/
create or replace function eventos_imutaveis() returns trigger
language plpgsql
set search_path = public as $$
begin
  if new.slug is distinct from old.slug then
    raise exception
      'O endereço de um evento não pode mudar: o código QR já pode estar impresso. Cria um evento novo.'
      using errcode = 'check_violation';
  end if;
  if new.id is distinct from old.id then
    raise exception 'O id de um evento não pode mudar.' using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists events_imutaveis on events;
create trigger events_imutaveis before update on events
  for each row execute function eventos_imutaveis();

create or replace function media_imutavel() returns trigger
language plpgsql
set search_path = public as $$
begin
  -- Uma fotografia não muda de casamento nem de ficheiro. Se mudasse, uma
  -- actualização mal escrita apontava a linha de um casamento para o objecto de
  -- outro, e o erro só aparecia na entrega.
  if new.event_id is distinct from old.event_id
     or new.storage_key is distinct from old.storage_key then
    raise exception 'O evento e o ficheiro de uma fotografia não podem mudar.'
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists event_media_imutavel on event_media;
create trigger event_media_imutavel before update on event_media
  for each row execute function media_imutavel();

create index if not exists event_media_evento_idx on event_media (event_id, created_at desc);
create index if not exists event_media_estado_idx on event_media (event_id, status);

/*
  O total ocupado é mantido por gatilho e não contado a cada pedido.

  Contar `sum(size_bytes)` de um casamento com milhares de ficheiros a cada
  upload é percorrer a tabela toda no momento de maior carga, que é
  precisamente durante a festa.
*/
create or replace function event_bytes_sync() returns trigger
language plpgsql
set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    update events set bytes_used = bytes_used + new.size_bytes where id = new.event_id;
  elsif tg_op = 'DELETE' then
    update events set bytes_used = greatest(0, bytes_used - old.size_bytes) where id = old.event_id;
  end if;
  return null;
end $$;

drop trigger if exists event_media_bytes on event_media;
create trigger event_media_bytes after insert or delete on event_media
  for each row execute function event_bytes_sync();

drop trigger if exists events_touch on events;
create trigger events_touch before update on events
  for each row execute function touch_updated_at();

alter table events enable row level security;
alter table event_media enable row level security;

/*
  Nada é lido nem escrito directamente por quem visita, nem sequer as linhas.

  O convidado não tem conta, por isso não há a quem dar permissões; e as
  fotografias vivem num bucket privado, que só se abre com URLs assinados. Tudo
  passa pelas Edge Functions, que correm com a service role e decidem o que
  mostrar conforme a hora de revelação, a moderação e a janela de upload.

  Ao casal, que é quem tem conta, dá-se acesso aos seus eventos e mais nada.
*/
drop policy if exists "casal gere os seus eventos" on events;
create policy "casal gere os seus eventos" on events
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "casal gere as suas fotografias" on event_media;
create policy "casal gere as suas fotografias" on event_media
  for all to authenticated
  using (exists (select 1 from events e where e.id = event_id and e.owner_id = (select auth.uid())))
  with check (exists (select 1 from events e where e.id = event_id and e.owner_id = (select auth.uid())));

-- ═══════════════════════════════════════════════════════════════════════════
-- Mostras: a galeria de visualização da estação de impressão
-- ═══════════════════════════════════════════════════════════════════════════
--
-- O que é: durante o casamento, entre o jantar e a pista, há uma mesa com uma
-- impressora. Nós carregamos as fotografias acabadas de tirar, cada uma com um
-- número, e os convidados vêem-nas no telemóvel a partir de um código QR. Quem
-- quiser uma diz o número ao operador, que a imprime.
--
-- Não é a galeria de convidados nem a galeria do casal, e por isso não vive nas
-- mesmas tabelas. Tudo aqui é oposto ao que aquelas fazem: ninguém carrega nada,
-- ninguém descarrega nada, não há conta, e o que se guarda é de propósito
-- pequeno e marcado. Vive dias, não anos.
--
-- O ponto que decide o desenho todo: o que se guarda no R2 já vem reduzido e
-- com a marca queimada nos pixels, feito no browser de quem carrega. Não há
-- versão grande escondida atrás de uma permissão, porque uma versão grande que
-- existe é uma versão grande que alguém acaba por ir buscar. O que o visitante
-- puder extrair é exactamente o que nós decidimos mostrar, e mais nada.

create table if not exists print_galleries (
  id uuid primary key default gen_random_uuid(),

  /*
    O endereço, impresso no código QR que fica em cima da mesa. Imutável pela
    mesma razão que o dos eventos: no minuto em que o cartão sai da impressora,
    mudá-lo é deitar a mesa fora.
  */
  slug text not null unique,

  name text not null,
  event_date date,

  /*
    Quando é que isto fechou. Nulo quer dizer aberta.

    Nada fecha sozinho, e é uma decisão: a mesa é nossa e a noite é de quem a
    está a viver, e uma galeria que se apaga a meio porque um relógio chegou ao
    fim é o género de surpresa que não se quer a meio de um casamento. Fecha
    quando alguém carregar em fechar, e reabre da mesma maneira.

    Quando fecha, fecha a sério: quem pedir as fotografias a partir daí não
    recebe lista nenhuma nem URL nenhum, e os URLs que já tivesse em mão expiram
    sozinhos em duas horas. Não é um estado guardado no browser de ninguém.
  */
  expires_at timestamptz,

  /*
    O próximo número a dar a uma fotografia que chegue sem nome numerado.

    O caminho normal é outro: quem carrega renomeia os ficheiros de 1 a duzentos
    e o número sai do nome (ver `mostra_numero`). Este contador é a rede para
    quando um ficheiro chega com um nome que não diz nada.

    Nunca recua. O convidado diz "quero a 37" ao operador, e se apagar a 37
    fizesse a 38 passar a 37, o operador imprimia outra fotografia a alguém que
    pediu aquela. Por este caminho, apagar deixa um buraco e a seguinte continua
    a andar para a frente.
  */
  next_number int not null default 1,

  owner_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Para quem já tinha corrido a versão anterior deste ficheiro, em que a mostra
-- se fechava sozinha ao fim de um número de horas.
alter table print_galleries alter column expires_at drop not null;

create index if not exists print_galleries_slug_idx on print_galleries (slug);
create index if not exists print_galleries_owner_idx on print_galleries (owner_id);

create table if not exists print_photos (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references print_galleries(id) on delete cascade,

  -- O número que o convidado lê no ecrã e diz ao operador.
  numero int not null,

  -- Chave no bucket privado. Já reduzida, já marcada. Não há original aqui.
  storage_key text not null,
  -- A miniatura da grelha, mais pequena ainda: é ela que carrega numa rede de
  -- casamento, com duzentas pessoas no mesmo ponto de acesso.
  thumb_key text not null,

  width int,
  height int,
  size_bytes bigint not null default 0,
  created_at timestamptz not null default now(),

  unique (gallery_id, numero)
);

create index if not exists print_photos_gallery_idx on print_photos (gallery_id, numero);

/*
  Os números já entregues, usados ou não.

  Existe por causa de uma janela que não se fechava de outra maneira. Entre
  pedir o número e a linha da fotografia entrar há vários segundos: a imagem é
  reduzida duas vezes e sobem dois ficheiros. Durante esses segundos o número
  estava entregue e não estava em lado nenhum — e uma segunda chamada, a pedir
  pelo nome do ficheiro um número que já tinha sido entregue automaticamente,
  não tinha como saber e levava-o também. A segunda a chegar batia no índice
  único e a fotografia não entrava.

  Medido, com duzentos ficheiros e dois carregamentos ao mesmo tempo: onze
  falhavam. Só acontecia com nomes numerados e nomes sem número no mesmo lote,
  que é precisamente o que acontece quando se arrasta uma pasta a meio da noite.

  Um número entregue fica aqui para sempre, mesmo que a fotografia nunca chegue
  a entrar ou seja apagada depois. É a mesma regra do contador e pela mesma
  razão: o convidado diz "quero a 37" ao operador, e a 37 tem de ser uma só
  fotografia a noite toda.
*/
create table if not exists print_numeros (
  gallery_id uuid not null references print_galleries(id) on delete cascade,
  numero int not null,
  created_at timestamptz not null default now(),
  primary key (gallery_id, numero)
);

-- As mostras que já existiam trazem os números que já lá estão.
insert into print_numeros (gallery_id, numero)
  select gallery_id, numero from print_photos
  on conflict do nothing;

alter table print_numeros enable row level security;

drop policy if exists "dono ve os numeros das suas mostras" on print_numeros;
create policy "dono ve os numeros das suas mostras" on print_numeros
  for all to authenticated
  using (exists (
    select 1 from print_galleries g where g.id = gallery_id and g.owner_id = (select auth.uid())))
  with check (exists (
    select 1 from print_galleries g where g.id = gallery_id and g.owner_id = (select auth.uid())));

/*
  O slug e o id não mudam depois de existirem, como nos eventos. A hora de fim
  pode mudar: prolongar uma mostra a meio da festa é uma coisa que acontece, e
  não parte nada.
*/
create or replace function mostras_imutaveis() returns trigger
language plpgsql
set search_path = public as $$
begin
  if new.slug is distinct from old.slug then
    raise exception
      'O endereço de uma mostra não pode mudar: o código QR já está em cima da mesa. Cria uma mostra nova.'
      using errcode = 'check_violation';
  end if;
  if new.id is distinct from old.id then
    raise exception 'O id de uma mostra não pode mudar.' using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists print_galleries_imutaveis on print_galleries;
create trigger print_galleries_imutaveis before update on print_galleries
  for each row execute function mostras_imutaveis();

/*
  O número de uma fotografia não muda depois de atribuído, e a chave também não.
  Ver a nota em `next_number`: é o número que liga o que o convidado diz ao que
  o operador imprime.
*/
create or replace function mostra_foto_imutavel() returns trigger
language plpgsql
set search_path = public as $$
begin
  if new.numero is distinct from old.numero then
    raise exception 'O número de uma fotografia não pode mudar: já está no ecrã de quem o vai dizer.'
      using errcode = 'check_violation';
  end if;
  if new.gallery_id is distinct from old.gallery_id
     or new.storage_key is distinct from old.storage_key then
    raise exception 'A mostra e o ficheiro de uma fotografia não podem mudar.'
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists print_photos_imutavel on print_photos;
create trigger print_photos_imutavel before update on print_photos
  for each row execute function mostra_foto_imutavel();

drop trigger if exists print_galleries_touch on print_galleries;
create trigger print_galleries_touch before update on print_galleries
  for each row execute function touch_updated_at();

/*
  Dá a uma fotografia o número com que ela vai ser pedida em voz alta.

  Com `p_pedido`, é esse o número: quem carrega renomeia os ficheiros de 1 a
  duzentos antes de os largar, e a fotografia chamada 10 tem de ser a 10 no
  ecrã. Sem ele, dá o primeiro livre a seguir ao maior que lá está.

  O primeiro livre conta com o que já existe e não só com o contador, e isso
  importa: misturar um lote com nomes numerados e outro sem eles, sem olhar ao
  que está lá, era distribuir um número já usado e ver a inserção falhar a meio
  de uma festa.

  Um número pedido que já exista é recusado aqui, com uma frase que se percebe.
  Podia deixar-se o índice único fazê-lo, mas o que ele diz é "duplicate key
  value violates unique constraint", e quem o lê está de pé ao lado de uma
  impressora.
*/
create or replace function mostra_numero(p_gallery uuid, p_pedido int default null)
returns int
language plpgsql
security definer
set search_path = public as $$
declare
  n int;
  contador int;
begin
  /*
    A linha da mostra é trancada antes de se decidir seja o que for.

    Sem isto havia uma corrida com um resultado mau: duas chamadas ao mesmo
    tempo liam as duas o mesmo `next_number`, e as duas recebiam o mesmo número.
    Medido com trinta chamadas em paralelo — saíam onze números distintos, e
    dezanove fotografias batiam no índice único e não entravam.

    Acontece com dois portáteis a carregar para a mesma mostra, ou com o mesmo
    portátil em dois separadores, que é uma coisa que ninguém planeia fazer e
    toda a gente acaba por fazer a meio de uma festa.

    O `for update` põe a segunda chamada à espera da primeira. Quem carrega um
    ficheiro de cada vez não dá por nada: a tranca dura o que dura esta função,
    e não o upload.

    O dono e a existência da mostra confirmam-se na mesma consulta, porque uma
    mostra que não é nossa não tem linha nenhuma para trancar.
  */
  select next_number into contador
    from print_galleries
   where id = p_gallery and owner_id = (select auth.uid())
     for update;

  if not found then
    raise exception 'Mostra não encontrada.' using errcode = 'no_data_found';
  end if;

  if p_pedido is not null and p_pedido > 0 then
    n := p_pedido;
  else
    /*
      O primeiro livre conta com três coisas: o contador, as fotografias que já
      entraram, e os números entregues que ainda não entraram. A terceira é a
      que fechou a janela descrita em `print_numeros`.
    */
    select greatest(
             contador,
             coalesce((select max(numero) from print_photos where gallery_id = p_gallery), 0) + 1,
             coalesce((select max(numero) from print_numeros where gallery_id = p_gallery), 0) + 1
           ) into n;
  end if;

  /*
    A entrega fica registada, e é o registo que diz se o número estava livre.

    A chave primária é que decide, e não uma pergunta feita antes: entre
    perguntar e escrever cabe outra chamada. A mensagem é escrita à mão porque
    quem a lê está de pé ao lado de uma impressora, e "duplicate key value
    violates unique constraint" não lhe diz o que fazer.
  */
  begin
    insert into print_numeros (gallery_id, numero) values (p_gallery, n);
  exception when unique_violation then
    raise exception 'Já existe a fotografia número %. Muda o nome do ficheiro ou apaga a que lá está.', n
      using errcode = 'unique_violation';
  end;

  /*
    O contador fica sempre à frente do maior número usado.

    É ele que garante que um lote sem nomes numerados, largado a seguir a um
    lote numerado, não volta ao princípio e não colide com nada.
  */
  update print_galleries
     set next_number = greatest(next_number, n + 1)
   where id = p_gallery;

  return n;
end $$;

-- O `anon` pelo nome, e não só o `public`: o Supabase dá-lhe a permissão
-- directamente em cada função nova, e tirá-la ao `public` não lha tira a ele.
revoke all on function mostra_numero(uuid, int) from public, anon;
grant execute on function mostra_numero(uuid, int) to authenticated;

-- A versão anterior, que só sabia dar o número seguinte. Sai: quem a chamasse
-- passava por cima da regra dos nomes.
drop function if exists mostra_proximo_numero(uuid);

alter table print_galleries enable row level security;
alter table print_photos enable row level security;

/*
  Ninguém lê isto sem conta, nem sequer as linhas.

  O convidado não tem conta e não fala com a base de dados: fala com a Edge
  Function `print-gallery`, que corre com a service role e é ela que decide se a
  mostra ainda está a horas. A regra do tempo tem de viver lá, e não aqui numa
  política que o browser podia contornar pedindo outra coisa.
*/
drop policy if exists "dono gere as suas mostras" on print_galleries;
create policy "dono gere as suas mostras" on print_galleries
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "dono gere as fotografias das suas mostras" on print_photos;
create policy "dono gere as fotografias das suas mostras" on print_photos
  for all to authenticated
  using (exists (
    select 1 from print_galleries g where g.id = gallery_id and g.owner_id = (select auth.uid())))
  with check (exists (
    select 1 from print_galleries g where g.id = gallery_id and g.owner_id = (select auth.uid())));

-- ═══════════════════════════════════════════════════════════════════════════
-- Ordem das fotografias, numa ida só
-- ═══════════════════════════════════════════════════════════════════════════
--
-- Arrastar uma fotografia mandava um pedido por cada fotografia da galeria. Numa
-- de seiscentas eram seiscentos pedidos ao mesmo tempo, e os que falhavam
-- falhavam calados: a ordem no ecrã deixava de ser a que ficava guardada.
--
-- Corre com as permissões de quem chama: quem decide é a política da tabela.
create or replace function ordenar_fotos(p_gallery uuid, p_ids uuid[])
returns int
language sql
set search_path = public as $$
  with nova as (
    select id, (posicao - 1)::int as posicao
      from unnest(p_ids) with ordinality as t(id, posicao)
  ), mexidas as (
    update photos f set sort_order = nova.posicao
      from nova
     where f.id = nova.id and f.gallery_id = p_gallery
       and f.sort_order is distinct from nova.posicao
    returning 1
  )
  select count(*)::int from mexidas
$$;

revoke all on function ordenar_fotos(uuid, uuid[]) from public, anon;
grant execute on function ordenar_fotos(uuid, uuid[]) to authenticated;

-- Quantas fotografias tem cada galeria.
--
-- Contado aqui e não no painel: a API devolve no máximo mil linhas por pedido, e
-- a partir da milésima fotografia as contagens do painel começavam a mentir.
create or replace view fotos_por_galeria with (security_invoker = true) as
  select gallery_id, count(*)::int as quantas, coalesce(sum(size_bytes), 0)::bigint as bytes
    from photos group by gallery_id;

revoke all on fotos_por_galeria from public, anon;
grant select on fotos_por_galeria to authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- O que o visitante sem conta nem sequer pode pedir
-- ═══════════════════════════════════════════════════════════════════════════
--
-- O Supabase dá ao `anon` todas as permissões sobre cada tabela nova do `public`
-- e deixa ao RLS o trabalho de não devolver nada. Funciona, mas é um cadeado só:
-- uma política escrita com um engano abria a tabela ao mundo. O site público só
-- lê as tabelas `site_*`; estas são todas lidas pelas Edge Functions ou pelo
-- painel, e o `anon` não tem nada que lhes tocar.
revoke all on
  admins, galleries, photos, access_attempts, gallery_events, gallery_favorites,
  events, event_media, print_galleries, print_photos, print_numeros
  from anon;

-- E as tabelas públicas são para ler. Escrever nelas é do painel.
revoke insert, update, delete, truncate, references, trigger on
  site_categories, site_photos, site_testimonials, site_service_covers,
  site_stories, site_story_blocks
  from anon;
