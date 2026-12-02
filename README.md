Projeto voltado à pagina e guide de wakfu.

O guia abre sem conta. Quem entra leva o progresso de cada personagem para outro aparelho. Tema, página aberta e menu ficam no navegador.

O progresso fica no Postgres. Na máquina local:

```sh
docker run -d --name wakfu-postgres -e POSTGRES_USER=wakfu -e POSTGRES_PASSWORD=wakfu -e POSTGRES_DB=wakfu -p 5432:5432 postgres:16
npm install
npm start
```

Copie `.env.example` para `.env` e preencha `DATABASE_URL`. `ADMIN_EMAILS` e `ADMIN_PASSWORD` criam o admin na subida. A senha fica só no `.env`, que não entra no git. O guia também aceita o link mágico.

Abre em http://127.0.0.1:4173. Sem SMTP, o link de entrada aparece na tela e no console. Em produção, `NODE_ENV=production` e as variáveis de `.env.example`.

A primeira conta vira admin se `ADMIN_EMAILS` estiver vazio. O cadastro fica em `/cadastro` e entra como usuário. Editor júnior se pede em Meu personagem e entra na hora; o admin recebe um aviso. Tradutor, VideoMaker, editor sênior e admin ainda se pedem em `/oficina` e esperam aprovação. Texto e vídeo que não publicam na hora ficam parados até um admin ou editor sênior aprovar, e o admin recebe um e-mail. Sem SMTP, esse aviso sai no console do servidor. Classes em `/classes`, dungeons em `/dungeons`. O set salvo na conta é o rascunho do build maker.

```sh
npm run catalog   # regenera data/catalog.json a partir de wakfu-jornada.html
npm test
```

Veja [CONTRIBUTING.md](CONTRIBUTING.md) para saber como propor alterações: a `main` só recebe mudanças por pull request.
