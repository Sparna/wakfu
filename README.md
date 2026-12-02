Projeto voltado à pagina e guide de wakfu.

O guia abre sem conta. Quem entra leva o progresso de cada personagem para outro aparelho. A conta tem até 12 personagens, cada um com foto opcional (PNG, JPEG ou WebP, reduzida para 256×256 no navegador), e um deles fica marcado como principal: é o que abre primeiro num aparelho novo e aparece em destaque no perfil público. Tema, página aberta e menu ficam no navegador.

O progresso fica no Postgres. Na máquina local:

```sh
docker run -d --name wakfu-postgres -e POSTGRES_USER=wakfu -e POSTGRES_PASSWORD=wakfu -e POSTGRES_DB=wakfu -p 5432:5432 postgres:16
npm install
npm start
```

Copie `.env.example` para `.env` e preencha `DATABASE_URL`. `ADMIN_EMAILS` e `ADMIN_PASSWORD` criam o admin na subida. A senha fica só no `.env`, que não entra no git. O guia também aceita o link mágico.

Abre em http://127.0.0.1:4173. Sem SMTP, os links de entrada e de cadastro saem no console do servidor. Com `DEV_MAGIC_LINK=1` eles aparecem também na tela, só fora de produção. Em produção, `NODE_ENV=production` e as variáveis de `.env.example`.

Admin vem só de `ADMIN_EMAILS` (depois de confirmar o e-mail) ou de outro admin. O último admin não consegue apagar a própria conta. O cadastro fica em `/cadastro`, entra como usuário e só vira conta quando a pessoa abre o link enviado ao e-mail. Editor júnior se pede em Meu personagem e entra na hora; o admin recebe um aviso. Tradutor, VideoMaker, editor sênior e admin ainda se pedem em `/oficina` e esperam aprovação. Texto e vídeo que não publicam na hora ficam parados até um admin ou editor sênior aprovar, e o admin recebe um e-mail. Sem SMTP, esse aviso sai no console do servidor. Classes em `/classes`, dungeons em `/dungeons`. O set salvo na conta é o rascunho do build maker.

```sh
npm run catalog   # regenera data/catalog.json a partir de wakfu-jornada.html
npm test
```

Veja [CONTRIBUTING.md](CONTRIBUTING.md) para saber como propor alterações: a `main` só recebe mudanças por pull request.
