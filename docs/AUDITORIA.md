# Auditoria do repositório

Leitura feita como um tech lead avaliando uma candidatura a AI Engineer: README, estrutura, testes, CI, código e a honestidade dos números. Data: 04/12/2026.

## Linha de base

Antes de qualquer mudança, numa máquina limpa com Node 22:

| Comando             | Resultado                                                                        |
| ------------------- | -------------------------------------------------------------------------------- |
| `npm ci`            | instala; `npm audit` aponta 9 avisos moderados, todos na cadeia do OpenTelemetry |
| `npm run typecheck` | passa, mas só cobre `src/`                                                       |
| `npm test`          | 29 testes passam, 1 pulado (Redis, sem `REDIS_URL`)                              |
| `npm run load:ci`   | passa                                                                            |

Não encontrei segredo, `.env`, dado pessoal sensível nem dado de empresa no repositório. A chave `sk-demo-lucas` é um placeholder de demonstração, recusado em produção.

## O que já está bom

- Código pequeno, legível, com injeção de dependência (`fetch`, relógio e store falsos nos testes).
- Dinheiro em nano-dólar inteiro, comparação de chave em tempo constante, conteúdo fora do Langfuse por padrão.
- README que não esconde limites e publica o método do benchmark.

## Problemas, por ordem de impacto

O README atual confessa vários defeitos em vez de corrigi-los. Para quem avalia, defeito conhecido e barato de corrigir pesa mais do que funcionalidade ausente.

### P0. Correção e segurança

1. **Cache compartilhado entre chaves de API.** A chave do cliente não entra no escopo do cache. Um cliente recebe a resposta gerada para o prompt de outro. É vazamento entre inquilinos.
2. **Cache semântico ignora o papel das mensagens.** O vetor junta system, histórico e pergunta. Um system prompt longo em comum faz perguntas diferentes passarem do limiar. E vem ligado por padrão, apesar de o embedder ser léxico e confundir "reais para dólares" com "dólares para reais".
3. **Disjuntor preso em `half_open`.** Se a sonda recebe 400, 401, 403 ou 404, ninguém libera a sonda e o provedor fica fora até o processo reiniciar.
4. **Mock fecha a cadeia de fallback em produção.** Com todos os provedores reais fora, o cliente recebe HTTP 200 com o eco do prompt.
5. **Chave do Gemini na query string.** Aparece em log de proxy e em mensagem de erro. A API aceita o cabeçalho `x-goog-api-key`.
6. **Guardrails com buracos listados no próprio README.** Injeção com acento passa, CPF com espaço passa, cartão com ponto passa, chaves da Groq, do Google e da AWS passam.
7. **Configuração numérica sem faixa.** `PORT=-1`, `SEMANTIC_THRESHOLD=7` ou `CIRCUIT_FAILURE_THRESHOLD=0.5` são aceitos.

### P1. Honestidade das medições

8. **O benchmark só dá zero falso positivo por causa de uma corrida.** Com uma conexão, a mesma carga dá 18 falsos positivos e o script ainda termina com código 0. As perguntas "inéditas" saem de um molde só e colidem entre si.
9. **Não há avaliação da qualidade do cache semântico.** O teste de carga mede vazão e custo. Falta um conjunto rotulado com precisão e recall por limiar, que é o número que justifica (ou não) ligar o recurso.
10. **`/metrics` declara contadores como `gauge`** e publica um histograma calculado sobre uma janela deslizante, que pode diminuir. Um Prometheus real rejeita ou interpreta errado.

### P2. Engenharia

11. **Typecheck não cobre `test/` nem `scripts/`.**
12. **Sem lint, sem formatador, sem cobertura medida.**
13. **Testes não exercitam o caminho com provedor real falso de ponta a ponta** (falha da OpenAI, fallback para o Gemini, disjuntor, cota devolvida). Faltam testes de cota, store, métricas e configuração.
14. **Dependências do OpenTelemetry com aviso de segurança.**
15. **CI sem lint, sem build, sem cobertura, sem permissões mínimas.**
16. **Faltam LICENSE, CONTRIBUTING, Makefile e devcontainer.**

### P3. Apresentação

17. **README longo e defensivo.** A seção de benchmark tem mais texto de ressalva do que resultado. Depois das correções acima, a maior parte das ressalvas some.

## Plano de execução

Na ordem: itens 1 a 7, depois 8 a 10, depois 11 a 16, e por fim o README com os números refeitos.

## Fora do escopo desta rodada

- **Streaming SSE.** É a maior lacuna funcional para um gateway. Fazer direito envolve traduzir três formatos de evento, decidir o que acontece com cache, cota e fallback depois do primeiro byte, e validar contra as APIs reais. Sem chave para validar, prefiro deixar no roadmap a publicar algo não verificado.
- **Catálogo de modelos e preços.** O README avisa que dois IDs foram aposentados. Atualizar IDs e preços exige conferir a documentação de cada provedor e uma chamada real. Fica como pendência.
- **Embedder neural.** Depende de modelo ou API externos. A interface `Embedder` já permite a troca.

## Resultado

Preenchido ao final, na seção abaixo.
