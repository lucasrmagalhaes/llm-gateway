# Decisões técnicas e trade-offs

Cada decisão abaixo tem o contexto, o que foi escolhido, o que ficou de fora e quanto custa. A ideia é registrar o raciocínio, inclusive onde a escolha tem um preço que eu aceitei. Os diagramas correspondentes estão em [ARQUITETURA.md](ARQUITETURA.md).

| # | Decisão | Custo aceito |
| --- | --- | --- |
| [1](#1-cache-isolado-por-chave-de-api) | Cache isolado por chave de API | Menos acertos de cache |
| [2](#2-cache-semântico-desligado-por-padrão) | Cache semântico desligado por padrão | O recurso mais vistoso não aparece na demonstração padrão |
| [3](#3-o-semântico-compara-só-a-última-pergunta) | O semântico compara só a última pergunta | Histórico diferente em um caractere não acerta |
| [4](#4-resposta-de-fallback-não-entra-no-cache) | Resposta de fallback não entra no cache | Durante uma queda, pedidos repetidos pagam de novo |
| [5](#5-reserva-de-orçamento-antes-da-chamada) | Reserva de orçamento antes da chamada, pelo pior caso | Pode recusar um pedido que caberia |
| [6](#6-dinheiro-em-nano-dólar-inteiro) | Dinheiro em nano-dólar inteiro | Conversão nas bordas |
| [7](#7-classificação-de-erro-em-três-grupos) | Erro de provedor em três grupos | Um 404 de modelo aposentado gasta uma tentativa por pedido |
| [8](#8-mock-fora-da-cadeia-de-reserva-em-produção) | Mock fora da cadeia de reserva em produção | Queda geral vira 503 |
| [9](#9-no-streaming-o-primeiro-pedaço-é-o-ponto-sem-volta) | No streaming, o primeiro pedaço é o ponto sem volta | Falha no meio não tem fallback |
| [10](#10-redação-em-streaming-com-retenção-de-48-caracteres) | Redação em streaming com retenção de 48 caracteres | O fim da resposta atrasa |
| [11](#11-stream-interrompido-é-cobrado-por-estimativa) | Stream interrompido é cobrado por estimativa | O valor pode diferir da fatura |
| [12](#12-fetch-direto-sem-sdk-dos-provedores) | `fetch` direto, sem SDK dos provedores | Mapeamento mantido à mão |
| [13](#13-guardrails-por-regex-com-dígito-verificador) | Guardrails por regex, com dígito verificador | Não pega paráfrase |
| [14](#14-disjuntor-na-memória-de-cada-instância) | Disjuntor na memória de cada instância | Cada instância descobre a queda sozinha |
| [15](#15-catálogo-embutido-com-sobreposição-por-arquivo) | Catálogo embutido, com sobreposição por arquivo | A tabela padrão envelhece |
| [16](#16-dependências-injetadas-em-vez-de-mocks-de-módulo) | Dependências injetadas em vez de mocks de módulo | `buildApp` tem mais parâmetros |
| [17](#17-números-publicados-são-recalculados-pelos-testes) | Números e exemplos publicados são recalculados pelos testes | Mudar comportamento obriga a regenerar arquivos |
| [18](#18-um-span-por-tentativa-filho-do-span-do-pedido) | Um span por tentativa, filho do span do pedido | Os tokens aparecem em dois spans do mesmo trace |
| [19](#19-telemetria-só-com-destino-configurado) | Telemetria só com destino configurado | Um SDK registrado de fora não recebe os spans do gateway |
| [20](#20-langfuse-por-otlp-como-opção-com-exportador-próprio) | Langfuse por OTLP como opção, com exportador próprio | Autenticação e tradução seguem a documentação, sem teste contra um Langfuse real |
| [21](#21-parâmetro-sem-suporte-é-erro) | Parâmetro sem suporte é erro, exceto os de amostragem | Quem não lê o aviso não sabe que `temperature`, `top_p` ou `seed` foi ignorado |
| [22](#22-o-estado-das-chamadas-fica-no-gateway) | O estado das chamadas fica no gateway | Mais um estado no store |
| [23](#23-redação-nos-valores-do-json-dos-argumentos) | Redação nos valores do JSON dos argumentos | Argumentos saem de uma vez no streaming |
| [24](#24-pedidos-idênticos-em-voo-dividem-a-chamada) | Pedidos idênticos em voo dividem a chamada | Uma falha chega a todos os que esperavam |

## 1. Cache isolado por chave de API

**Contexto.** Na versão original, a chave do cache era o hash de modelo, parâmetros e mensagens. Dois clientes com o mesmo prompt compartilhavam a entrada.

**Decisão.** A identidade do cliente entra no hash do cache exato e no contexto do semântico.

**Alternativa descartada.** Cache global com opção de isolamento por cliente. O padrão seguro precisa ser o padrão: a resposta de um modelo depende do prompt inteiro, e um prompt pode conter dado que só aquele cliente deveria ver de volta.

**Custo.** Dois clientes com a mesma pergunta pagam duas vezes. Num produto em que todos os usuários passam pela mesma chave de API, nada muda.

## 2. Cache semântico desligado por padrão

**Contexto.** O embedder local é léxico: hashing de unigramas e bigramas, sem modelo neural. Ele veio ligado por padrão na versão original.

**Decisão.** Medir antes de decidir. No conjunto de 90 pares rotulados, a precisão no limiar padrão é de 57,1%, e 14 de 15 pares com as mesmas palavras e sentido invertido ("reais para dólares" contra "dólares para reais") são tratados como iguais. Com esse resultado, o recurso vem desligado.

**Alternativa descartada.** Subir o limiar. A 0,90 a precisão vai a 90,9%, mas 2 inversões ainda passam, e nenhum sinônimo é reconhecido em limiar nenhum. O problema é o método, não o número.

**Custo.** A demonstração padrão não mostra acerto semântico. Em troca, a medição e a conclusão ficam no README, e a interface `Embedder` mais o script de avaliação deixam pronta a comparação com um modelo neural.

## 3. O semântico compara só a última pergunta

**Contexto.** A versão original gerava um vetor só com system prompt, histórico e pergunta concatenados. Um system prompt longo em comum dominava o vetor e fazia perguntas diferentes parecerem iguais.

**Decisão.** A semelhança é medida só na última mensagem do usuário. Cliente, modelo, parâmetros, system prompt e histórico entram num hash e precisam ser idênticos.

**Alternativa descartada.** Ponderar as partes no vetor. Mais um parâmetro para ajustar, sem garantia.

**Custo.** Conversas longas quase nunca acertam, porque o histórico raramente coincide. O cache semântico passa a servir para o caso em que ele faz sentido: a primeira pergunta de uma conversa.

## 4. Resposta de fallback não entra no cache

**Contexto.** Se o cliente pediu o modelo A e o B respondeu, gravar essa resposta na chave de A faria o cache devolver texto do B mesmo depois de A voltar.

**Decisão.** Só é gravada a resposta que veio do modelo pedido. Para o modelo `auto`, pular provedor sem chave não conta como fallback.

**Custo.** Durante a queda de um provedor, pedidos repetidos chamam o provedor de reserva todas as vezes.

## 5. Reserva de orçamento antes da chamada

**Contexto.** Conferir o saldo, chamar o provedor e depois debitar deixa uma janela: pedidos concorrentes passam todos na conferência e estouram o teto juntos.

**Decisão.** Incrementar o gasto com a estimativa do pior caso (`INCRBY`, atômico no Redis), conferir o total, e desfazer se passou. Depois da resposta, ajustar para o custo real. A estimativa usa `max_tokens` de saída e o preço do modelo mais caro da cadeia, porque ainda não se sabe qual vai atender.

**Alternativa descartada.** Script Lua com conferência e débito numa operação só. Resolve o mesmo problema com mais uma peça para manter, e o store em memória precisaria imitá-lo.

**Custo.** Por alguns milissegundos a chave tem reservado mais do que vai gastar. Uma chave perto do limite pode ter recusado um pedido que caberia pelo custo real.

## 6. Dinheiro em nano-dólar inteiro

**Contexto.** Um pedido custa frações de centavo. Somar milhares de valores assim em ponto flutuante acumula erro, e a comparação com o teto deixa de ser confiável.

**Decisão.** O contador é um inteiro em nano-dólar. A conversão para USD só acontece na borda, para exibir. Um teste faz mil reservas de 0,0001 USD e confere 0,1 exato.

**Custo.** Duas funções de conversão e a disciplina de não misturar unidades. O limite de inteiro seguro do JavaScript permite cerca de 9 milhões de dólares por chave por dia, o que não é uma restrição prática.

## 7. Classificação de erro em três grupos

**Contexto.** A versão original tratava todo erro de provedor do mesmo jeito: tentava o próximo e, se todos falhassem, respondia 503. Um pedido inválido virava 503, e uma chave errada abria o disjuntor.

**Decisão.** Três grupos, descritos em [ARQUITETURA.md](ARQUITETURA.md#roteamento-e-classificação-de-erros). 400 e 422 voltam ao cliente como 400. 401, 403 e 404 passam para o próximo sem contar para o disjuntor. 408, 429, 5xx, erro de rede e tempo esgotado passam para o próximo e contam.

**Custo.** Um modelo aposentado pelo provedor responde 404 a cada pedido, e o gateway continua tentando, porque o disjuntor não abre. É o comportamento certo para a saúde do provedor, mas custa uma viagem de rede por pedido até alguém corrigir o catálogo.

## 8. Mock fora da cadeia de reserva em produção

**Contexto.** O mock fecha a cadeia de fallback de todos os modelos, o que é ótimo para demonstrar sem chave. Em produção, com todos os provedores fora, o cliente recebia HTTP 200 com o eco do próprio prompt.

**Decisão.** Com `NODE_ENV=production`, o mock só responde quando pedido pelo nome. `MOCK_FALLBACK_ENABLED` permite mudar isso de forma explícita.

**Custo.** Nenhum relevante. Uma queda geral vira 503, que é o que ela é.

## 9. No streaming, o primeiro pedaço é o ponto sem volta

**Contexto.** Em streaming, os cabeçalhos e o status saem antes do corpo. Se o gateway responder 200 assim que abre a conexão com o provedor, uma falha imediata do provedor não tem mais como virar fallback nem erro em JSON.

**Decisão.** Esperar o primeiro evento do provedor antes de responder. Até ali vale tudo do caminho comum, inclusive trocar de provedor. Depois dali, uma falha vira um quadro `error` no stream.

**Alternativa descartada.** Fallback no meio do stream, pedindo ao segundo provedor que continue o texto. A resposta seria uma colagem de dois modelos, e o cliente não teria como saber.

**Custo.** O tempo até o primeiro byte do gateway passa a ser o tempo até o primeiro evento do provedor. Como o cliente não tem o que mostrar antes disso, a diferença percebida é nenhuma.

## 10. Redação em streaming com retenção de 48 caracteres

**Contexto.** Um email pode chegar como `ana@exam` num evento e `ple.com` no seguinte. Redigir cada evento sozinho deixa os dois pedaços passarem.

**Decisão.** Reter os últimos 48 caracteres até chegar mais texto, e reter mais quando um padrão está casando até o fim do buffer. O resultado é idêntico ao de redigir o texto inteiro.

**Alternativa descartada.** Segurar a resposta toda e redigir no fim. É o que o modo `block` faz, porque nele uma resposta com dado sensível precisa ser recusada inteira. No modo `redact` isso jogaria fora o motivo de usar streaming.

**Custo.** O fim da resposta atrasa até 48 caracteres, e uma resposta curta sai num pedaço só. Um dado sensível com mais de 48 caracteres antes de ficar reconhecível pode ter o começo liberado.

## 11. Stream interrompido é cobrado por estimativa

**Contexto.** O uso de tokens só chega no último evento. Se o stream cai ou o cliente desiste, esse evento não vem, mas o provedor cobra o que gerou.

**Decisão.** Ajustar a reserva para uma estimativa do parcial, a 4 caracteres por token, em vez de devolvê-la inteira.

**Alternativa descartada.** Devolver a reserva. Um cliente poderia consumir respostas longas quase inteiras e desconectar antes do fim, sem gastar orçamento.

**Custo.** O valor registrado pode diferir do cobrado pelo provedor, para mais ou para menos.

## 12. `fetch` direto, sem SDK dos provedores

**Contexto.** O gateway usa uma fatia pequena de cada API: um pedido de chat, com e sem streaming e com ferramentas.

**Decisão.** Cinco adaptadores escritos sobre `fetch`, o maior com cerca de 360 linhas, e um leitor de SSE próprio. O `fetch` é um parâmetro, o que torna os testes diretos.

**Alternativa descartada.** Os SDKs oficiais. Seriam três dependências grandes, cada uma com sua política de retry e de timeout, que o gateway precisaria desligar para o fallback e o disjuntor funcionarem como descrito.

**Custo.** O mapeamento é mantido à mão, e mudanças nas APIs não chegam por atualização de pacote. Nesta versão os adaptadores foram escritos a partir da documentação e testados só com respostas simuladas. É a principal [limitação](../README.md#limitações-conhecidas) do projeto.

## 13. Guardrails por regex, com dígito verificador

**Contexto.** Redigir todo número de 11 dígitos como CPF estraga número de pedido, protocolo e telefone.

**Decisão.** CPF e cartão só são redigidos se o dígito verificador conferir (módulo 11 e Luhn). Chaves de API são reconhecidas pelo prefixo. A detecção de injeção é uma lista de padrões, comparada sem acento.

**Alternativa descartada.** Um modelo classificador. Daria mais cobertura, e traria latência, custo e uma dependência externa para um projeto que precisa rodar sem chave.

**Custo.** Regex não pega injeção parafraseada nem dado sensível fora dos formatos listados. É uma primeira barreira barata. Não substitui uma defesa de verdade.

## 14. Disjuntor na memória de cada instância

**Contexto.** Com várias instâncias, um disjuntor compartilhado faria todas pararem de chamar um provedor ao mesmo tempo.

**Decisão.** Estado local. Cada instância conta as próprias falhas.

**Alternativa descartada, por ora.** Estado no Redis. Exige decidir quem faz a sonda em `half_open` entre N instâncias e o que acontece quando o próprio Redis cai. Está no roadmap, e não vale a complexidade antes de existir a necessidade.

**Custo.** Com N instâncias, uma queda de provedor custa até N vezes o limite de falhas em chamadas perdidas, em vez de uma vez.

## 15. Catálogo embutido, com sobreposição por arquivo

**Contexto.** Preços e identificadores de modelo mudam com frequência, e modelos são aposentados. Uma tabela fixa no código obriga a um novo deploy a cada mudança.

**Decisão.** A tabela padrão continua no código, para o projeto funcionar sem configuração. Um arquivo JSON apontado por `GATEWAY_CATALOG_FILE` substitui ou acrescenta entradas, com validação estrita na subida: campo desconhecido, reserva que aponta para modelo inexistente ou preço negativo impedem o servidor de subir.

**Alternativa descartada.** Buscar preços numa API na subida. Acrescenta uma dependência de rede ao momento em que menos se quer uma.

**Custo.** A tabela padrão envelhece. Em 23/12/2026 ela foi refeita pela documentação dos provedores, porque três dos quatro modelos já tinham saído do ar. Modelos novos também mudam o que aceitam no pedido, então cada entrada pode dizer se aceita `temperature` (`acceptsTemperature`) e levar campos fixos (`upstreamParams`).

## 16. Dependências injetadas em vez de mocks de módulo

**Contexto.** Testar fallback, disjuntor e cota exige controlar a rede e o tempo.

**Decisão.** `buildApp` recebe `fetch`, relógio, store e ambiente como parâmetros. Os testes passam versões falsas, e o `fetch` falso derruba o teste se um host não previsto for chamado.

**Alternativa descartada.** `vi.mock` nos módulos e temporizadores falsos globais. Funciona, mas acopla o teste ao caminho dos arquivos e esconde de quem lê o código quais são as fronteiras do sistema.

**Custo.** Mais parâmetros em `buildApp` e em algumas classes. Em troca, nenhum teste dorme esperando o disjuntor nem depende da rede.

## 17. Números publicados são recalculados pelos testes

**Contexto.** Documentação com números e exemplos de saída apodrece em silêncio: o código muda e o texto continua afirmando o resultado antigo.

**Decisão.** O que dá para recalcular de forma determinística é recalculado a cada execução dos testes e comparado ao arquivo publicado: o resultado da avaliação do cache semântico (`eval/results/semantic-cache.json`) e todas as respostas de [EXEMPLOS.md](EXEMPLOS.md). O benchmark de latência não entra, porque tempo varia entre máquinas. Ele tem data, ambiente e comando para repetir.

**Custo.** Uma mudança de comportamento que altere uma resposta obriga a rodar `npm run docs:examples` e revisar o diff. É o efeito desejado.

## 18. Um span por tentativa, filho do span do pedido

**Contexto.** Até aqui havia um span por pedido, `chat.completion`. Num pedido com fallback, a tentativa que falhou, o erro dela e o tempo que ela gastou não apareciam no trace. As convenções GenAI do OpenTelemetry descrevem a chamada a um modelo como um span CLIENT, com `gen_ai.provider.name`, `server.address` e `error.type`.

**Decisão.** O pedido vira um span SERVER, `POST /v1/chat/completions`, filho do `traceparent` de quem chamou. Cada chamada a provedor vira um filho `chat {modelo}`, inclusive as que falharam, o pulo do disjuntor aberto e a resposta do cache. O roteador só avisa um observador (`AttemptObserver`) de cada tentativa e não sabe de spans. Cada chamada ao observador é isolada: um erro dentro dele vai para o log e não conta como falha do provedor, então não muda o fallback nem o disjuntor. O span do pedido mantém os atributos do span antigo, para consultas que já existiam.

**Alternativa descartada.** Manter um span só e registrar as tentativas como eventos. Os eventos não têm duração nem status próprios, e os backends GenAI (Langfuse, por exemplo) não os tratam como chamadas a modelo.

**Custo.** O span do pedido e o da tentativa vencedora têm `gen_ai.usage.*`, então quem soma tokens por todos os spans conta duas vezes. A documentação manda somar pelos spans de tentativa ou pelas métricas, e o envio ao Langfuse tira o uso do span do pedido.

## 19. Telemetria só com destino configurado

**Contexto.** O span antigo era criado em todo pedido pela API global do OpenTelemetry, que sem SDK registrado não faz nada, mas cobra a criação dos objetos. A instrumentação nova tem mais spans e métricas por pedido.

**Decisão.** Sem destino configurado (collector de traces, de métricas ou Langfuse por OTLP), a telemetria é um objeto nulo: a rota não ganha hooks, nenhum span ou medida é criado e o SDK não é importado. Com destino, `startTelemetry` importa o SDK sob demanda e monta provedores só do gateway, que o `buildApp` recebe. Os provedores e o propagador não viram globais: o gateway passa o contexto de cada span e lê o `traceparent` com o próprio propagador. Só o logger de diagnóstico do OpenTelemetry (`diag`), por onde o SDK escreve as falhas de exportação, é global, porque a API não tem outro. Se o SDK falhar ao ligar, a telemetria fica desligada com um aviso, e o gateway sobe. Os testes injetam uma telemetria com exportadores em memória.

**Alternativas descartadas.** Criar sempre os spans e deixar o SDK decidir. Funciona com qualquer SDK registrado de fora do gateway, mas cobra de todo pedido o custo de quem não usa. Registrar os provedores do gateway como globais, como na primeira versão. Com outro SDK já registrado, o registro falha em silêncio: os destinos do gateway param e o texto do prompt vai ao SDK externo, sem as regras de conteúdo de cada destino.

**Custo.** Um SDK registrado por fora (um `--import` de instrumentação automática, por exemplo) não recebe os spans nem as métricas do gateway, e os spans dele não viram pais dos spans do gateway. O gateway avisa disso na subida. Para juntar os dois, basta apontá-los para o mesmo collector. O logger de diagnóstico do gateway, no nível de `OTEL_LOG_LEVEL`, toma o lugar do logger do SDK externo.

## 20. Langfuse por OTLP como opção, com exportador próprio

**Contexto.** O gateway mandava ao Langfuse um trace e uma generation por pedido pela API de ingestão. O Langfuse recebe OpenTelemetry em `/api/public/otel`, o que traz o trace inteiro, com as tentativas. O Langfuse Cloud deixou de aceitar traces pela ingestão em 16/11/2026, e o self-hosted só tem o endpoint OTLP a partir da v3.22.

**Decisão.** Com `otlp`, os spans vão ao Langfuse por OTLP e a ingestão fica desligada, para nenhum pedido chegar duas vezes. O padrão `LANGFUSE_EXPORT=auto` escolhe `otlp` no Langfuse Cloud, que não aceita mais a ingestão, e com `LANGFUSE_PROJECT_ID`, e mantém a ingestão no self-hosted sem ele, que pode ser anterior à v3.22, com um aviso na subida. A autenticação é a da documentação atual do Langfuse: Bearer com a chave secreta e o id do projeto. Sem o id, o gateway usa Basic com as duas chaves e avisa na subida. O envio usa um exportador pequeno, por `fetch`, em vez do exportador OTLP padrão, e traduz os spans para os atributos do Langfuse (generation por tentativa, custo, nome do trace).

**Alternativa descartada.** O `OTLPTraceExporter` padrão com os cabeçalhos do Langfuse. Ele soma os cabeçalhos de `OTEL_EXPORTER_OTLP_HEADERS`, que costumam levar a credencial do collector, e a mandaria ao Langfuse.

**Custo.** Há um exportador a mais para manter. A autenticação e a tradução para os atributos do Langfuse seguem a documentação dele e não foram testadas contra um Langfuse em execução. A Basic no OTLP não aparece na documentação atual e pode ser recusada. Um self-hosted anterior à v3.22 com `LANGFUSE_PROJECT_ID` definido iria por OTLP e precisa de `LANGFUSE_EXPORT=ingestion`. No outro sentido, um self-hosted v4 sem o id do projeto fica na ingestão, que ele recusa no modo de escrita padrão sem que o envio falhe (HTTP 207): o aviso da subida aponta o id do projeto. O OTLP passa pelo SDK do OpenTelemetry, então `OTEL_SDK_DISABLED=true` o desliga junto, também com aviso.

## 21. Parâmetro sem suporte é erro

**Contexto.** `top_p`, `stop`, `response_format` e `seed` eram aceitos e descartados. O cliente recebia 200 e não tinha como saber que o pedido foi atendido pela metade.

**Decisão.** Cada adaptador declara o que não aceita. Se o modelo pedido não aceita um campo, a resposta é 400 com o nome do campo, sem chamar ninguém. Uma reserva que não aceita é pulada e aparece em `gateway.attempts`. Um campo que o gateway não conhece também dá 400.

**Exceção: a amostragem (`temperature`, `top_p` e `seed`).** O modelo que não usa um desses campos atende sem ele, e a resposta avisa em `gateway.ignored_parameters` e no cabeçalho `x-gateway-ignored-parameters`. A primeira versão os recusava. Como muitos clientes os mandam em todo pedido, até com o valor padrão (`top_p: 1`), isso tirava o Gemini, a Anthropic e a DeepSeek da reserva deles, e uma queda da OpenAI virava 503 com os outros provedores de pé.

**Alternativa descartada.** Aceitar tudo e só avisar. Quem não lê o aviso continua enganado. Isso é tolerável na amostragem, que muda a variação da resposta, e não em `response_format`, `stop` ou nas ferramentas, que mudam o que o cliente pode fazer com ela. O `seed` ficou com a amostragem porque a própria OpenAI só promete repetir a resposta na medida do possível.

**Custo.** Quebra clientes que funcionavam por acaso: um pedido com `stop` ao `gpt-6-luna` ou com `json_object` ao `claude-sonnet-5-6` passou de 200 a 400. Na amostragem, quem não lê o aviso não sabe que o valor não valeu: um teste que depende de `seed` precisa conferir o campo. Um campo novo da OpenAI também dá 400 até alguém o acrescentar aqui.

## 22. O estado das chamadas fica no gateway

**Contexto.** O Gemini 3 manda uma `thoughtSignature` com a chamada de ferramenta e a exige de volta com o resultado. O Claude Sonnet 5.6 manda blocos de raciocínio e os espera de volta. O formato da OpenAI não tem onde levar nenhum dos dois.

**Decisão.** Guardar no store por 24 horas, por cliente e id da chamada, e recolocar quando a conversa volta. Sem assinatura guardada, vai o valor substituto que o Google documenta. O raciocínio só volta se o que veio antes dele não mudou, porque a Anthropic responde 400 quando mudou. Sem ele, a conversa segue.

**Alternativa descartada.** Mandar esses dados ao cliente em `extra_content`, como faz o Google. Medi com o SDK oficial 7.69.0: `create()` e `stream()` devolvem o campo, mas `runTools()` o descarta, e o ciclo automático quebraria.

**Custo.** Com várias instâncias e sem Redis, a conversa que cai em outra instância usa o valor substituto, que o Google desaconselha como rotina, e o Claude perde o raciocínio da etapa anterior. Um `system` que muda a cada pedido, com a hora por exemplo, tem o mesmo efeito. Sem Redis, o cache e esse estado dividem um limite de 32 milhões de caracteres na memória. Quando ele enche, sai primeiro o cache, do mais antigo ao mais novo, e o estado só sai para dar lugar a outro estado. Isso tem dois custos: com muito estado guardado sobra pouco espaço, ou nenhum, para o cache, e o limite é um só para todos os clientes, então um que abra muitas conversas ainda pode tirar o estado de outro antes das 24 horas. Com Redis, o limite é o que estiver configurado nele.

## 23. Redação nos valores do JSON dos argumentos

**Contexto.** Os argumentos de uma ferramenta são JSON em texto. Trocar um cartão por `[cartao]` direto no texto quebra o JSON quando o valor é um número.

**Decisão.** Percorrer o JSON e trocar só os valores, sem reescrever o resto. Vale para os argumentos do modelo e para o histórico. Texto que não é JSON passa pela redação comum. No streaming, os argumentos ficam retidos até a chamada estar completa.

**Alternativa descartada.** Redigir em fragmentos, como no texto. Um número partido em dois pedaços já teria saído como número quando o segundo chegasse.

**Custo.** Com a redação ligada, os argumentos não chegam aos poucos. E a ferramenta recebe o marcador: `enviar_email` recebe `[email]`. Quem precisa do dado real tem que usar `GUARDRAIL_MODE=off`.

## 24. Pedidos idênticos em voo dividem a chamada

**Contexto.** O cache só ajuda depois que a primeira resposta termina. Dois pedidos iguais que chegavam juntos pagavam duas vezes.

**Decisão.** O segundo pedido espera a chamada do primeiro e recebe a mesma resposta, com `cache: "coalesced"` e custo zero. A chave é a do cache exato, que inclui o cliente, mais a cadeia de reserva. Onde o cache exato não vale, a junção também não. No streaming, os eventos ficam guardados até o fim, quem chega no meio recebe desde o começo, e o provedor só é cancelado quando o último cliente sai.

**Alternativa descartada.** Trava no Redis, para juntar também entre instâncias. O segundo pedido teria que receber o stream de outro processo, e uma instância que caísse no meio prenderia a trava. O ganho não justifica antes de existir a necessidade.

**Custo.** Uma falha chega a todos os que esperavam, em vez de cada um tentar por si. Com N instâncias, ainda pode haver N chamadas. E o gateway lê o provedor no ritmo dele, então guarda na memória a resposta de um cliente lento, limitada por `max_tokens`.
