Projeto voltado à pagina e guide de wakfu.

O guia abre sem conta. Quem entra leva o progresso de cada personagem para outro aparelho. A conta tem até 12 personagens, cada um com foto opcional (PNG, JPEG ou WebP, reduzida para 256×256 no navegador), e um deles fica marcado como principal: é o que abre primeiro num aparelho novo e aparece em destaque no perfil público. Tema, página aberta e menu ficam no navegador. Cada clique manda à conta só a marca, a anotação ou o nível que mudou. Aberto direto do arquivo ou de um site sem servidor, o guia esconde Entrar, Classes e DGs e guarda tudo só no navegador.

O progresso fica no Postgres. Na máquina local:

```sh
docker run -d --name wakfu-postgres -e POSTGRES_USER=wakfu -e POSTGRES_PASSWORD=wakfu -e POSTGRES_DB=wakfu -p 5432:5432 postgres:16
npm install
npm start
```

Copie `.env.example` para `.env` e preencha `DATABASE_URL`. `ADMIN_EMAILS` e `ADMIN_PASSWORD` criam o admin na subida. A senha fica só no `.env`, que não entra no git. O guia também aceita o link mágico.

Abre em http://127.0.0.1:4173. Sem SMTP, os links de entrada e de cadastro saem no console do servidor. Com `DEV_MAGIC_LINK=1` eles aparecem também na tela, só fora de produção. Em produção, `NODE_ENV=production` e as variáveis de `.env.example`.

Admin vem só de `ADMIN_EMAILS` (depois de confirmar o e-mail) ou de outro admin. O último admin não consegue apagar a própria conta. O cadastro fica em `/cadastro`, entra como usuário e só vira conta quando a pessoa abre o link enviado ao e-mail. Editor júnior se pede em Meu personagem e entra na hora; o admin recebe um aviso. Tradutor, VideoMaker, editor sênior e admin ainda se pedem em `/oficina` e esperam aprovação. Texto e vídeo que não publicam na hora ficam parados até um admin ou editor sênior aprovar, e o admin recebe um e-mail. Sem SMTP, esse aviso sai no console do servidor. Quem revisa vê na `/oficina` o autor, o texto, as imagens e os vídeos de cada edição e pode deixar uma nota para quem enviou. As imagens das edições sobem para o próprio site (PNG, JPEG ou WebP, até 1 MB, reduzidas para 1600 px no navegador); link de imagem de outro site não entra. Vídeo continua sendo link do YouTube ou da Twitch.

Limites, por janela: 30 tentativas de entrar, pedir link ou cadastrar por IP a cada 15 minutos (e 8 por e-mail); 20 edições e 60 imagens por hora para cada pessoa. Admin não tem limite de edição nem de imagem.

Classes em `/classes`, dungeons em `/dungeons`. O set salvo na conta é o rascunho do build maker.

```sh
npm run catalog   # regenera data/catalog.json a partir de wakfu-jornada.html
npm test
```

Veja [CONTRIBUTING.md](CONTRIBUTING.md) para saber como propor alterações: a `main` só recebe mudanças por pull request.
