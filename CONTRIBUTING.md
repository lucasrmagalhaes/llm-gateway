# Como contribuir

Requer Node.js 22.9 ou mais novo.

```bash
npm ci
npm run check    # lint, typecheck, testes com cobertura e build
```

Antes de abrir um pull request:

1. `npm run check` precisa passar. O CI roda o mesmo, mais o teste do store contra um Redis real e `npm run load:ci`.
2. Mudança de comportamento vem com teste. Os testes não chamam rede: use `fakeUpstreams` de `test/helpers/app.ts` para simular provedores.
3. Mexeu no embedder, no limiar ou no cache semântico? Rode `npm run eval:semantic` e inclua o `eval/results/semantic-cache.json` novo. Um teste falha se o arquivo ficar desatualizado.
4. Mexeu no caminho do pedido? Rode `npm run load` e atualize a tabela do README com os números de `benchmark/latest.json`. Não edite números à mão.
5. Mudou a resposta de algum pedido? Rode `npm run docs:examples` e revise o diff de `docs/EXEMPLOS.md`. Um teste falha se o arquivo ficar desatualizado, e outro confere os links entre os documentos.
6. Commits no estilo Conventional Commits, em português: `fix: ...`, `feat: ...`, `docs: ...`.

Nunca inclua chave de API, `.env` ou dado real de cliente. `.env.example` só tem placeholders.
