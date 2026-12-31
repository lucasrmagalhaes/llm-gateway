# Ferramentas (function calling): contrato de tradução

> **Estado: implementado**, testado só com provedores simulados. Nenhuma linha desta tabela foi confirmada com uma chave real.

O cliente fala sempre o formato Chat Completions da OpenAI. Cada adaptador traduz na ida e na volta. A documentação foi consultada em 2026-12-23, e as da DeepSeek e do Claude Sonnet 5.6 em 2026-12-25, sem nenhuma chamada a modelo. O que ela não diz está em [O que não foi confirmado](#o-que-não-foi-confirmado).

- [Resumo](#resumo)
- [Definição da ferramenta](#definição-da-ferramenta)
- [tool_choice](#tool_choice)
- [Chamadas paralelas](#chamadas-paralelas)
- [Chamada e resultado](#chamada-e-resultado)
- [Eventos de streaming](#eventos-de-streaming)
- [Motivo de parada](#motivo-de-parada)
- [O que cada provedor não aceita](#o-que-cada-provedor-não-aceita)
- [Regras do gateway](#regras-do-gateway)
- [Decisões da implementação](#decisões-da-implementação)
- [O que não foi confirmado](#o-que-não-foi-confirmado)
- [Fontes](#fontes)

As colunas valem para a API e o modelo padrão do catálogo:

| Provedor | API | Modelo |
| --- | --- | --- |
| OpenAI | Chat Completions | `gpt-6-luna`, com `reasoning_effort: "none"` |
| Anthropic | Messages, versão `2023-06-01` | `claude-sonnet-5-6`, com `thinking` sempre ligado, e `claude-haiku-5-5`, com `thinking` desligado |
| Gemini | `generateContent`, v1beta | `gemini-3.5-flash-lite` |
| Groq | Chat Completions compatível | `openai/gpt-oss-120b`, com `reasoning_effort: "low"` |
| DeepSeek | Chat Completions compatível | `deepseek-flash`, com `thinking` desligado |

## Resumo

| | OpenAI | Anthropic | Gemini | Groq | DeepSeek |
| --- | --- | --- | --- | --- | --- |
| Definição | sem mudança | `input_schema` | `functionDeclarations` | sem mudança | sem mudança |
| `tool_choice` | sem mudança | `auto`, `any`, `tool`, `none` | `AUTO`, `ANY`, `NONE` | sem mudança | sem mudança |
| Mais de uma chamada por resposta | sim | sim | sim | não no `gpt-oss-120b` | sim, segundo o esquema da resposta |
| `parallel_tool_calls: false` | sim | sim, dentro de `tool_choice` | **erro** | sim | **erro** |
| Argumentos da chamada | texto JSON | objeto | objeto | texto JSON | texto JSON |
| Resultado | mensagem `tool` | bloco `tool_result` em mensagem `user` | parte `functionResponse` em mensagem `user` | mensagem `tool` | mensagem `tool` |
| Argumentos no stream | em fragmentos | em fragmentos | inteiros | inteiros ou em fragmentos | em fragmentos |
| Particularidade | só aceita ferramentas sem raciocínio | recusa resultado fora de ordem; o Sonnet 5.6 quer o raciocínio de volta | exige assinatura em cada etapa | responde 400 quando o modelo erra a chamada | só aceita ferramentas aqui sem raciocínio |

## Definição da ferramenta

| OpenAI (entrada) | Anthropic | Gemini | Groq | DeepSeek |
| --- | --- | --- | --- | --- |
| `tools[].type: "function"` | some | agrupa tudo em `tools: [{ functionDeclarations: [...] }]` | igual | igual |
| `function.name` | `name` | `name` | igual | igual |
| `function.description` | `description` | `description`; sem ela, vai o nome, porque a API a marca como obrigatória | igual | igual |
| `function.parameters` | `input_schema` | `parametersJsonSchema`, que aceita JSON Schema | igual | igual |
| sem `parameters` | `{ "type": "object" }`, porque o campo é obrigatório | o campo é omitido | igual | igual |
| `function.strict: true` | `strict: true` na ferramenta | não há campo; usa o modo `VALIDATED`, que vale para o pedido inteiro | repassado, efeito não documentado | **erro**: só existe na base beta |

Limites que o gateway confere antes de chamar o provedor, para o mesmo pedido servir em toda a cadeia de reserva:

- **Nome:** letras, dígitos, `_` e `-`, até 64 caracteres. É a regra da OpenAI e da Groq. O Gemini também exige começar por letra ou `_`.
- **Quantidade:** até 128 ferramentas, o limite publicado pela Groq. Nomes repetidos são recusados.
- **`strict` no Haiku 5.5:** até 20 ferramentas, 24 parâmetros opcionais e 16 com união de tipos. O jeito da OpenAI de declarar um opcional, `["string", "null"]`, conta como união. O gateway não confere isso: repassa a recusa da Anthropic.

## tool_choice

| OpenAI (entrada) | Anthropic | Gemini (`functionCallingConfig`) | Groq | DeepSeek |
| --- | --- | --- | --- | --- |
| ausente ou `"auto"` | `{ type: "auto" }` | `mode: "AUTO"`, ou `"VALIDATED"` com `strict` | igual | igual |
| `"none"` | `{ type: "none" }` | `mode: "NONE"` | igual | igual |
| `"required"` | `{ type: "any" }` | `mode: "ANY"` | igual | igual |
| função nomeada | `{ type: "tool", name }` | `mode: "ANY"` e `allowedFunctionNames: [name]` | igual | igual |

- `tool_choice` sem `tools`, ou com um nome que não está em `tools`, é recusado pelo gateway.
- **Anthropic:** `any` e `tool` dão 400 nos modelos Fable e Mythos 5.1 e 5.2, e em Opus e Sonnet 5.5 e 5.6. O gateway recusa antes, com `unsupported_parameter`. O Haiku 5.5 aceita.
- **DeepSeek:** `required` e função nomeada dão 400 com o raciocínio ligado. Desligado, como no catálogo, valem as quatro formas.
- **Groq:** se o modelo não cumprir a escolha, a resposta é 400. Isso inclui `"none"` quando ele tenta chamar mesmo assim.

## Chamadas paralelas

| OpenAI (entrada) | Anthropic | Gemini | Groq | DeepSeek |
| --- | --- | --- | --- | --- |
| ausente ou `true` | padrão do provedor | padrão do provedor | padrão do provedor | padrão do provedor |
| `false` | `disable_parallel_tool_use: true` dentro de `tool_choice` (não vai com `none`) | **sem equivalente: erro** | `parallel_tool_calls: false` | **sem equivalente: erro** |

`true` permite mais de uma chamada, não obriga. Por isso não é erro no `gpt-oss-120b`, que faz uma por vez segundo a tabela da Groq.

## Chamada e resultado

A chamada, na mensagem do assistente:

| OpenAI | Anthropic | Gemini | Groq | DeepSeek |
| --- | --- | --- | --- | --- |
| `tool_calls[]` | bloco `tool_use` em `content` | parte `functionCall`, em mensagem `model` | igual | igual |
| `id` | `id`, só com letras, dígitos, `_` e `-` | `id`; se faltar, o gateway cria um | igual | igual |
| `function.name` | `name` | `name` | igual | igual |
| `function.arguments` (texto) | `input` (objeto) | `args` (objeto) | igual | igual |
| `content: null` | sem bloco de texto, porque texto vazio é inválido | sem parte de texto | igual | igual |
| sem equivalente | blocos `thinking` e `redacted_thinking`, no começo da mensagem, quando o modelo raciocina | `thoughtSignature` na primeira chamada de cada etapa | sem equivalente | `reasoning_content`, só com raciocínio ligado |

O resultado, enviado pelo cliente:

| OpenAI | Anthropic | Gemini | Groq | DeepSeek |
| --- | --- | --- | --- | --- |
| mensagem `role: "tool"` | bloco `tool_result`, em mensagem `user` | parte `functionResponse`, em mensagem `user` | igual, sem o campo `name` | igual |
| `tool_call_id` | `tool_use_id` | `id`, mais o `name` da função, tirado da chamada | igual | igual |
| `content` (texto) | `content` (texto); vazio, o campo é omitido | `response: { output: texto }`, porque precisa ser objeto | igual | igual |
| vários resultados seguidos | todos na mesma mensagem, antes de qualquer texto | todos na mesma mensagem, na ordem das chamadas | igual | igual |

O gateway confere o histórico: cada chamada tem um resultado logo depois, e não há resultado sem chamada. Sem essa checagem o mesmo erro teria efeitos diferentes. A Anthropic responde 400, e o Gemini devolve uma resposta vazia, sem erro.

O formato da OpenAI não tem marca de erro para o resultado. A falha vai descrita no texto, e o gateway não preenche `is_error` nem `error`, para não adivinhar.

## Eventos de streaming

O cliente recebe sempre os pedaços da OpenAI:

```text
delta: { role: "assistant" }
delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] }
delta: { tool_calls: [{ index: 0, function: { arguments: "{\"cid" } }] }
delta: { tool_calls: [{ index: 0, function: { arguments: "ade\":\"Recife\"}" } }] }
delta: {}, finish_reason: "tool_calls"
[DONE]
```

| Momento | OpenAI | Anthropic | Gemini | Groq | DeepSeek |
| --- | --- | --- | --- | --- | --- |
| Começa a chamada | `delta.tool_calls[]` com `id` e `name` | `content_block_start` com bloco `tool_use` | parte `functionCall`, já completa | `delta.tool_calls[]` | `delta.tool_calls[]` |
| Argumentos | fragmentos de `function.arguments` | `input_json_delta.partial_json` | `args`, objeto inteiro | fragmentos ou texto inteiro | fragmentos |
| Termina a chamada | próximo `index` ou `finish_reason` | `content_block_stop` | a própria parte | próximo `index` ou `finish_reason` | próximo `index` ou `finish_reason` |
| Fim | `finish_reason`, depois `usage` | `message_delta`, depois `message_stop` | último pedaço com `finishReason` | `finish_reason` | `finish_reason`, com `usage` no último pedaço |
| Erro no meio | objeto `error` | evento `error` | objeto `error` | objeto `error` ou texto em `x_groq.error` | `finish_reason` de interrupção |

- **Índice:** na Anthropic, `index` conta também os blocos de texto. O gateway numera as chamadas por conta própria, a partir de 0.
- **Primeiro pedaço:** na OpenAI, `role` e a primeira chamada podem vir juntos ou separados. O leitor aceita os dois.
- **Sem argumentos:** se a Anthropic não mandar nenhum fragmento, os argumentos são `{}`.

## Motivo de parada

| `finish_reason` devolvido | OpenAI, Groq e DeepSeek | Anthropic | Gemini |
| --- | --- | --- | --- |
| `tool_calls` | há `tool_calls` na resposta | `tool_use` | há `functionCall`, porque não existe um motivo próprio |
| `stop` | `stop` | `end_turn`, `stop_sequence` | `STOP` |
| `length` | `length` | `max_tokens`, `model_context_window_exceeded` | `MAX_TOKENS` |
| `content_filter` | `content_filter` (OpenAI e DeepSeek) | `refusal` | `SAFETY`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `RECITATION`, ou pedido bloqueado |
| falha do modelo, tenta a reserva | 400 com `failed_generation` (Groq); `insufficient_system_resource` e `aborted` (DeepSeek) | nenhum | `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, `TOO_MANY_TOOL_CALLS`, `MALFORMED_RESPONSE` |

`length` e `content_filter` têm prioridade sobre `tool_calls`. Com `length`, a chamada pode estar cortada. Na Anthropic, uma recusa pode chegar depois de uma chamada completa, que não deve ser executada.

## O que cada provedor não aceita

"Erro" é um 400 do gateway que diz o campo e o modelo. "Ignora" é atender sem o campo e avisar na resposta.

| Parâmetro | OpenAI | Anthropic | Gemini | Groq | DeepSeek |
| --- | --- | --- | --- | --- | --- |
| `temperature` | repassa | **ignora**, exceto 1: a API só aceita 1 | **ignora**: obsoleto, o provedor não usa | repassa | repassa; **ignora** com o raciocínio ligado |
| `top_p` | repassa | **ignora**: a API só aceita 0.99 | **ignora**: obsoleto, o provedor não usa | repassa | **ignora**, exceto 1: o provedor usa sempre 1 |
| `stop` | **erro** no `gpt-6-luna`; nos demais, até 4 | `stop_sequences` | `stopSequences`, até 5 | até 4 | repassa, até 4 no gateway |
| `seed` | repassa (obsoleto) | **ignora**: não existe na API | repassa | repassa | **ignora**: não documentado |
| `response_format: json_object` | repassa | **erro** | `responseMimeType: "application/json"` | repassa | repassa |
| `response_format: json_schema` | repassa | `output_config.format` | `responseFormat.text` | repassa; **erro** com `tools` ou `stream` | **erro** |
| `parallel_tool_calls: false` | repassa | traduz | **erro** | repassa | **erro**: não documentado |
| `tools` | **erro** nos modelos abaixo | traduz | traduz | repassa | repassa; **erro** com `strict: true` |

- **Modelos da OpenAI que só aceitam ferramentas na Responses API:** GPT-6, 6.2 e 6.3 Astra, GPT-6.1 e 6.2 Sol, e GPT-6.1 Terra. Nenhum está no catálogo padrão. O gateway não fala a Responses API.
- **Raciocínio na OpenAI:** desde o GPT-5.4, Chat Completions só aceita ferramentas com `reasoning_effort: "none"`. O catálogo já manda esse valor para o `gpt-6-luna`.
- **Raciocínio na DeepSeek:** vem ligado por padrão. Ligado, uma conversa com ferramentas exige devolver o `reasoning_content` de cada etapa, que o formato da OpenAI não carrega. Uma entrada do catálogo sem `thinking: { "type": "disabled" }` recusa `tools` e ignora `temperature`, com aviso.
- **JSON com ferramentas no Haiku 5.5:** é aceito, mas a Anthropic avisa que, com `thinking` desligado, o modelo pode deixar de fazer uma chamada necessária.
- **Conteúdo que não é texto**, como imagem, áudio e arquivo, é recusado em todos, inclusive no resultado de uma ferramenta.
- **Recusados em todos:** `functions` e `function_call` (obsoletos), ferramentas `type: "custom"` e `tool_choice` do tipo `allowed_tools`.

## Regras do gateway

### Parâmetro sem suporte

1. A checagem é feita contra o **modelo pedido**. Se ele não aceita o parâmetro, a resposta é 400 com o código `unsupported_parameter`, sem chamar ninguém.
2. Um **modelo de reserva** que não aceita o parâmetro é pulado. Ele aparece em `gateway.attempts` como `skipped_unsupported`.
3. Com `auto`, vale o primeiro modelo da cadeia que aceita tudo. Se nenhum provedor com chave aceita, a resposta é 400. O mock não conta, porque o eco dele esconderia a recusa. Ele só conta quando nenhum outro tem chave. A mesma regra vale para um modelo pedido pelo nome que está sem chave: sem ela, a resposta seria um 503, e o cliente repetiria um pedido que nunca vai passar.
4. Valores neutros não são erro: `n: 1`, `parallel_tool_calls: true`, `response_format: { type: "text" }` e campos `null`.
5. Um campo que o gateway não conhece também dá 400. As exceções são `user`, que não muda a resposta, e `stream_options`, porque o uso de tokens já vem sempre no último pedaço.

**A amostragem é a exceção: `temperature`, `top_p` e `seed`.** A regra é uma só, em `src/providers/support.ts`:

- **Ajuste fino** (`temperature`, `top_p`, `seed`): o modelo que não usa o campo atende sem ele, continua na cadeia e avisa. Muitos clientes mandam esses campos em todo pedido, até com o valor padrão, como `top_p: 1`, e recusá-los deixaria o Gemini, a Anthropic e a DeepSeek fora da reserva deles. O `seed` já é "melhor esforço" no contrato da OpenAI.
- **Contrato da resposta** (`tools`, `tool_choice`, `parallel_tool_calls: false`, `stop`, `response_format`): o cliente depende dele para ler a resposta, então a falta é erro.

Vale para qualquer valor. Não há aviso quando o valor pedido é o que o provedor usa de todo jeito: `temperature: 1` na Anthropic e `top_p: 1` na DeepSeek.

O aviso vem em `gateway.ignored_parameters` e no cabeçalho `x-gateway-ignored-parameters`, com e sem streaming. Conferido na documentação em 2026-12-31: do Claude 4.7 em diante, a Anthropic responde 400 a `temperature` diferente de 1 e a `top_p` diferente de 0.99. O Gemini ignora os dois desde o 3.5 Flash-Lite, mas avisa que modelos futuros podem recusá-los. Na DeepSeek sem raciocínio, `top_p` é fixo em 1.

### Assinatura do Gemini

O Gemini 3 devolve uma `thoughtSignature` com a chamada e responde 400 se ela não voltar junto com o resultado. O formato da OpenAI não tem campo para isso.

O Google usa um campo extra, `extra_content`. Medi com o SDK oficial `openai` 7.69.0 e um `fetch` falso:

| Forma de uso do SDK | Devolve `extra_content`? |
| --- | --- |
| `create()`, reenviando a mensagem recebida | sim |
| `stream()`, reenviando a mensagem final | sim |
| `runTools()`, com e sem streaming | **não** |

Por isso o gateway guarda a assinatura no store (Redis ou memória), por cliente e `id` da chamada, com prazo de validade. O cliente não precisa fazer nada.

Quando não há assinatura guardada, vai o valor que o Google documenta para histórico vindo de outro modelo, `skip_thought_signature_validator`. É o caso do fallback no meio da conversa. O Google desaconselha esse uso como rotina.

### Raciocínio do Claude Sonnet 5.6

O Sonnet 5.6 raciocina sempre, e os blocos `thinking` e `redacted_thinking` de uma chamada devem voltar com o resultado dela, sem nenhuma mudança. Sem eles não há erro, mas o modelo perde o raciocínio que levou à chamada. O gateway os guarda do mesmo jeito que a assinatura do Gemini, e eles nunca vão ao cliente.

Há uma condição. Nos modelos 5.6, um bloco só vale se `system`, `tools` e as mensagens anteriores forem os mesmos de quando ele foi escrito. Se algo mudou, a resposta é 400. Por isso cada bloco é guardado com uma impressão digital do que o precedia:

| Situação | O que o gateway manda |
| --- | --- |
| Nada mudou antes da chamada | os blocos, no começo da mensagem |
| O cliente mudou o `system`, uma ferramenta ou uma mensagem anterior | a conversa sem esses blocos |
| Um bloco anterior não foi achado (prazo vencido, outra instância sem Redis) | a conversa sem ele e sem os seguintes, porque a sequência não pode ter buraco |
| A chamada veio de outro provedor | a conversa sem blocos |

Um `system` com a data ou a hora muda a cada pedido, e nesse caso o raciocínio nunca volta. Para aproveitá-lo, deixe o `system` fixo.

### Fallback no meio da conversa

O histórico é traduzido do zero para cada provedor, então a conversa pode mudar de um para outro entre duas etapas. O `id` da chamada é mantido. Só na Anthropic ele é trocado, e de forma repetível, quando tem caractere que ela não aceita.

### JSON inválido vindo do modelo

- **Na resposta:** os argumentos vão ao cliente como vieram, porque o contrato da OpenAI avisa que podem ser inválidos. Essa resposta não entra no cache.
- **No histórico:** OpenAI, Groq e DeepSeek recebem o texto como está. Anthropic e Gemini exigem objeto, então o texto vai dentro de `{ "INVALID_JSON": "..." }`.
- **Na Groq:** o 400 com `failed_generation` é falha do modelo, não do cliente. O gateway tenta a reserva, sem contar para o disjuntor. Os outros 400 encerram o pedido.

### Dados pessoais nos argumentos

A redação lê o JSON e troca só os valores. Trocar direto no texto quebraria o JSON quando o dado é um número: `{"cartao":4111111111111111}` viraria `{"cartao":[cartao]}`.

Isso tem dois custos:

- **No streaming**, com a redação ligada, os argumentos ficam retidos e saem de uma vez, no fim da resposta. Com `GUARDRAIL_MODE=off`, passam em fragmentos.
- **A ferramenta recebe o marcador.** Uma função `enviar_email` recebe `[email]` no lugar do endereço. Quem precisa do dado real tem que desligar a redação.

### Dados pessoais nas definições

As descrições e os schemas de `tools` e de `response_format` e as sequências de `stop` passam pelos guardrails de entrada, como as mensagens, e contam no limite de `MAX_INPUT_CHARS`, 32 000 caracteres por padrão. Os cuidados:

- **Só o texto do schema é redigido:** `title`, `description`, `$comment` e `examples`. Em qualquer outro lugar, como `enum`, `const`, `pattern`, `default` e os nomes de propriedade, trocar o valor mudaria o sentido: dois emails num `enum` virariam duas opções iguais. Aí a resposta é 400 `guardrail_blocked`, com o caminho do campo (`tools[0].function.parameters.properties.para.enum`) e sem repetir o dado. Quem precisa de um email num `enum` tem que desligar a redação ou trocar o valor por um código.
- **Nomes não contam como injeção.** Uma propriedade chamada `show_system_prompt` passa. Descrições e qualquer valor com espaços continuam na busca.
- **Limites do schema** (`minimum`, `maximum`, `multipleOf`) ficam como vieram. Um inteiro grande pode parecer um cartão, e trocá-lo por texto invalidaria o schema.
- **Um `id` de chamada com dado sensível** vira `call_redacted_1`, `call_redacted_2` e assim por diante, para a chamada continuar ligada ao resultado.
- **Os nomes** de ferramenta e de formato não são conferidos. Eles só têm letras, dígitos, `_` e `-`, e um marcador os invalidaria. Não ponha dado pessoal neles.

**Sobre `MAX_INPUT_CHARS`.** Muitas ferramentas com descrição longa passam de 32 000 caracteres, e o limite pode subir até 128 000. O custo está na redação: um texto comum leva milissegundos, mas um feito para isso, como uma sequência enorme sem espaços, cresce com o quadrado do tamanho. Medido numa VPS de 6 núcleos: cerca de 0,9 s com 32 000 caracteres, 4 s com 64 000 e 17 s com 128 000, com o processo parado para os outros clientes. Suba só o necessário, e só com clientes de confiança.

## Decisões da implementação

Pontos que só apareceram ao escrever os adaptadores:

- **`json_schema` na Anthropic e no Gemini.** Só o schema é traduzido. `name` e `strict` não têm campo na Anthropic nem no Gemini. A `description` vai dentro do schema na Anthropic e não é enviada ao Gemini. Essa é a única informação que se perde sem erro. Sem `schema`, a Anthropic recusa o pedido.
- **`strict` na Anthropic** exige `additionalProperties: false`. O gateway só acrescenta isso à ferramenta sem `parameters`. Nas outras, o schema vai como veio.
- **`stop`** é limitado a 4 sequências para todos, inclusive o Gemini, que aceita 5. Assim o pedido serve em toda a cadeia.
- **Gemini no stream.** As chamadas saem no fim da resposta, porque a assinatura pode vir numa parte separada. Uma assinatura solta fica com a primeira chamada.
- **Tokens de raciocínio do Gemini** agora entram na saída e no custo. Antes ficavam de fora.
- **Stream sem motivo de parada** é tratado como falha do provedor, com ou sem chamada, porque o texto ou os argumentos podem estar cortados.
- **`schema_enforcement_failed`**, da Anthropic, vira `length`.
- **Cache.** O semântico fica fora dos pedidos com `tools`, e uma resposta com `content_filter` não é gravada em nenhum dos dois.

## O que não foi confirmado

A documentação não responde a estes pontos. A última coluna é o que o adaptador faz para não depender da resposta.

| Provedor | Dúvida | Como o adaptador se protege |
| --- | --- | --- |
| OpenAI | `finish_reason` com função forçada: `stop` ou `tool_calls` | decide pela presença de chamadas |
| OpenAI | `top_p` e `seed` no `gpt-6-luna` | repassa; uma recusa volta como `upstream_rejected` |
| Anthropic | tamanho máximo do `id` e quantidade máxima de ferramentas | repassa a recusa |
| Anthropic | se o raciocínio continua válido quando a redação troca um argumento da própria chamada | a documentação só cita o que vem antes do bloco, então envia; uma recusa volta como `upstream_rejected` |
| Gemini | se o `gemini-3.5-flash-lite` exige a assinatura; a página fala em "Gemini 3" | trata como exigida |
| Gemini | em que pedaço do stream vem a assinatura | lê em qualquer parte, inclusive de texto vazio |
| Gemini | se a assinatura continua válida quando a redação troca um argumento | envia assim mesmo; uma recusa volta como `upstream_rejected` |
| Gemini | palavras-chave aceitas em `parametersJsonSchema` | repassa o schema sem mexer |
| Groq | se os argumentos chegam inteiros ou em fragmentos | junta por `index`, serve para os dois |
| Groq | efeito de `strict` em ferramentas | repassa |
| Groq | se o 400 de `tool_choice` não cumprido traz `failed_generation` | sem o campo, continua como erro do pedido |
| Groq | `json_object` junto com `tools` | repassa |
| DeepSeek | o que ela faz com um campo que não documenta, como `seed` | o gateway não manda o campo; o de amostragem é ignorado com aviso, os outros são recusados |
| DeepSeek | se `content` pode ser `null` na mensagem do assistente com chamadas | manda `null`, como a OpenAI |
| DeepSeek | `json_object` junto com `tools` | repassa |

Fontes oficiais que se contradizem, e o lado escolhido:

- **`stop` no `gpt-6-luna`:** o SDK 7.69.0 não cita a restrição, a especificação atual cita. Vale a especificação.
- **Paralelismo no `gpt-oss-120b`:** a tabela da Groq diz que não, um exemplo dela usa esse modelo. Vale a tabela, e o leitor aceita várias chamadas.
- **`temperature` no `gemini-3.5-flash-lite`:** a API diz que é ignorada a partir do Gemini 3.6 Flash, e o guia inclui o 3.5 Flash-Lite. Vale o guia.

O teste de contrato opcional com chave real, primeiro item do roadmap, é o que resolveria esta lista.

## Fontes

As páginas da OpenAI, da Groq, da DeepSeek e do Gemini foram lidas por uma ferramenta que devolve cópias e trechos, e não a página original. As do Gemini eram cópias do começo de novembro de 2026. A especificação da OpenAI, a descrição da API do Gemini, os SDKs e as páginas da Anthropic foram lidos direto.

- **OpenAI:** [especificação da API](https://github.com/openai/openai-openapi), [function calling](https://developers.openai.com/api/docs/guides/function-calling), [gpt-6-luna](https://developers.openai.com/api/docs/models/gpt-6-luna), [migração para Responses](https://developers.openai.com/api/docs/guides/migrate-to-responses), [lista de implantação](https://developers.openai.com/api/docs/guides/deployment-checklist)
- **Anthropic:** [definir ferramentas](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools), [tratar chamadas](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls), [uso paralelo](https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use), [streaming](https://platform.claude.com/docs/en/build-with-claude/streaming), [motivos de parada](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons), [limites de strict](https://platform.claude.com/docs/en/build-with-claude/structured-outputs/earlier-models), [parâmetros por modelo](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration), [raciocínio com ferramentas](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use), [blocos de raciocínio](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/blocks), [conferência do que vem antes](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks), [migração para o Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide)
- **Gemini:** [function calling no generateContent](https://ai.google.dev/gemini-api/docs/generate-content/function-calling), [assinaturas](https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures), [novidades do 3.6 Flash e do 3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/generate-content/whats-new-gemini-3.6), [saída estruturada](https://ai.google.dev/gemini-api/docs/generate-content/structured-output), [descrição da API](https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta)
- **Groq:** [ferramentas locais](https://console.groq.com/docs/tool-use/local-tool-calling), [modelos e paralelismo](https://console.groq.com/docs/tool-use/overview), [referência da API](https://console.groq.com/docs/api-reference), [compatibilidade com a OpenAI](https://console.groq.com/docs/openai), [saída estruturada](https://console.groq.com/docs/structured-outputs)
- **DeepSeek:** [ferramentas](https://api-docs.deepseek.com/guides/tool_calls/), [referência da API](https://api-docs.deepseek.com/api/create-chat-completion/), [raciocínio](https://api-docs.deepseek.com/guides/thinking_mode/)

O guia de function calling que o Google mostra primeiro é o da Interactions API, outra API. O gateway usa `generateContent`, que o Google chama de legada, mas com suporte completo.
