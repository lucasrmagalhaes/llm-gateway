const dashboardHtml = `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Gateway de LLM</title>
    <style>
      :root {
        color-scheme: light;
        --bg: #efe7d8;
        --ink: #1c1712;
        --card: #fbf6ee;
        --line: #d9cebc;
        --muted: #6d6256;
        --ok: #1d6b45;
        --warn: #8a5a12;
        --bad: #8e2f2a;
        --bar: #241c16;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        background:
          radial-gradient(circle at top left, #f6f1e6, transparent 36%),
          var(--bg);
        color: var(--ink);
        font-family: "Iowan Old Style", Palatino, Georgia, serif;
      }
      header {
        background: var(--bar);
        color: #f6f0e6;
        padding: 28px 8vw 24px;
      }
      header p { margin: 8px 0 0; max-width: 68ch; color: #e4d8c6; font-family: "IBM Plex Sans", "Segoe UI", sans-serif; }
      main { padding: 28px 8vw 64px; }
      h1 { font-weight: 500; font-size: 40px; letter-spacing: -0.03em; margin: 0; }
      h2 { font-size: 22px; font-weight: 500; margin: 0 0 12px; }
      .toolbar, .grid, .table-wrap, .note {
        background: var(--card);
        border: 1px solid var(--line);
        border-radius: 18px;
      }
      .toolbar {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        align-items: end;
        padding: 16px;
        margin-bottom: 18px;
      }
      label { display: grid; gap: 6px; font-family: "IBM Plex Sans", "Segoe UI", sans-serif; font-size: 13px; color: var(--muted); }
      input {
        font: 14px/1.4 ui-monospace, "Cascadia Code", monospace;
        padding: 8px 10px;
        border-radius: 10px;
        border: 1px solid var(--line);
        background: white;
        color: var(--ink);
        min-width: 240px;
      }
      button {
        font-family: "IBM Plex Sans", "Segoe UI", sans-serif;
        background: var(--bar);
        color: #f6f0e6;
        border: 0;
        border-radius: 999px;
        padding: 10px 16px;
        cursor: pointer;
      }
      button.secondary { background: transparent; color: var(--ink); border: 1px solid var(--line); }
      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        gap: 1px;
        background: var(--line);
        overflow: hidden;
        margin-bottom: 18px;
      }
      .stat { background: var(--card); padding: 16px 18px 18px; }
      .stat span { display: block; color: var(--muted); font-family: "IBM Plex Sans", "Segoe UI", sans-serif; font-size: 13px; }
      .stat strong { display: block; margin-top: 8px; font-size: 28px; font-weight: 500; font-variant-numeric: tabular-nums; }
      .table-wrap { overflow-x: auto; }
      table { width: 100%; border-collapse: collapse; font-family: "IBM Plex Sans", "Segoe UI", sans-serif; font-size: 14px; }
      th, td { text-align: left; padding: 12px 14px; border-bottom: 1px solid var(--line); vertical-align: top; }
      th { color: var(--muted); font-weight: 600; font-size: 12px; letter-spacing: 0.04em; text-transform: uppercase; }
      .pill { display: inline-block; border-radius: 999px; padding: 2px 8px; font-size: 12px; }
      .closed { background: #e5f4eb; color: var(--ok); }
      .half_open { background: #f8ecd4; color: var(--warn); }
      .open { background: #f8e4e2; color: var(--bad); }
      .unknown { background: #eee; color: var(--muted); }
      .note { padding: 16px 18px; margin-top: 18px; color: var(--muted); font-family: "IBM Plex Sans", "Segoe UI", sans-serif; font-size: 14px; line-height: 1.5; }
      .status { font-family: "IBM Plex Sans", "Segoe UI", sans-serif; font-size: 13px; color: var(--muted); }
      code { font-family: ui-monospace, monospace; font-size: 12px; }
    </style>
  </head>
  <body>
    <header>
      <h1>Gateway de LLM</h1>
      <p>
        Painel operacional do proxy. Os numeros vêm de <code>GET /v1/gateway/stats</code>.
        p50 e p95 usam nearest-rank na janela recente de ate 4096 pedidos bem sucedidos.
        O custo e uma estimativa da tabela interna, nao uma fatura do provedor.
      </p>
    </header>
    <main>
      <form class="toolbar" id="toolbar">
        <label>Chave da API
          <input id="key" value="__DEFAULT_KEY__" autocomplete="off" />
        </label>
        <button type="submit">Atualizar</button>
        <button class="secondary" id="reset" type="button">Zerar contadores</button>
        <div class="status" id="status">Aguardando a primeira leitura.</div>
      </form>
      <section class="grid" id="cards"></section>
      <section class="table-wrap" tabindex="0" aria-label="Numeros por provedor">
        <table>
          <thead>
            <tr>
              <th>Provedor</th>
              <th>Disjuntor</th>
              <th>Chamadas</th>
              <th>Cache</th>
              <th>Erros</th>
              <th>p95 da chamada</th>
              <th>Custo</th>
              <th>Economia</th>
            </tr>
          </thead>
          <tbody id="providers"></tbody>
        </table>
      </section>
      <section class="note" id="budget">Orcamento da chave aparece depois que a leitura autenticada funciona.</section>
    </main>
    <script>
      const keyInput = document.querySelector("#key");
      const statusNode = document.querySelector("#status");
      const cards = document.querySelector("#cards");
      const providers = document.querySelector("#providers");
      const budgetNode = document.querySelector("#budget");
      const stored = sessionStorage.getItem("gateway-key");
      if (stored) keyInput.value = stored;

      const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
      const percent = new Intl.NumberFormat("pt-BR", { style: "percent", maximumFractionDigits: 1 });
      const number = new Intl.NumberFormat("pt-BR");

      function ms(value) {
        return value === null || value === undefined ? "sem dados" : value.toFixed(1) + " ms";
      }

      function card(label, value) {
        return "<article class='stat'><span>" + label + "</span><strong>" + value + "</strong></article>";
      }

      async function loadBudget(headers) {
        const response = await fetch("/v1/gateway/budget", { headers });
        if (!response.ok) {
          budgetNode.textContent = "Nao foi possivel ler o orcamento desta chave.";
          return;
        }
        const budget = await response.json();
        budgetNode.textContent =
          "Chave de " + budget.userId +
          ". Gasto hoje " + money.format(budget.spentUsd) +
          " de " + money.format(budget.dailyBudgetUsd) +
          ". Restante " + money.format(budget.remainingUsd) +
          ". Limite de " + number.format(budget.rpm) + " pedidos por minuto.";
      }

      async function load() {
        const key = keyInput.value.trim();
        sessionStorage.setItem("gateway-key", key);
        const headers = key ? { authorization: "Bearer " + key } : {};
        const response = await fetch("/v1/gateway/stats", { headers });
        if (!response.ok) {
          statusNode.textContent = "Falha ao ler estatisticas (HTTP " + response.status + ").";
          return;
        }
        const stats = await response.json();
        statusNode.textContent = "Atualizado agora. Janela de latencia com " + number.format(stats.latencyMs.samples) + " amostras.";
        const hit = stats.cache.hitRate === null ? "sem dados" : percent.format(stats.cache.hitRate);
        cards.innerHTML = [
          card("Pedidos", number.format(stats.requests)),
          card("Acerto de cache", hit),
          card("p50", ms(stats.latencyMs.p50)),
          card("p95", ms(stats.latencyMs.p95)),
          card("Custo", money.format(stats.cost.usd)),
          card("Economia", money.format(stats.cost.savedUsd)),
          card("Fallbacks", number.format(stats.fallbacks)),
          card("Cota recusada", number.format(stats.quotaRejects))
        ].join("");
        const rows = Object.entries(stats.providers);
        providers.innerHTML = rows.length
          ? rows.map(([name, item]) =>
              "<tr><td>" + name + "</td><td><span class='pill " + item.circuit + "'>" + item.circuit + "</span></td><td>" +
              number.format(item.upstreamCalls) + "</td><td>" + number.format(item.cacheServes) + "</td><td>" +
              number.format(item.errors) + "</td><td>" + ms(item.latencyMs.p95) + "</td><td>" +
              money.format(item.costUsd) + "</td><td>" + money.format(item.savedUsd) + "</td></tr>"
            ).join("")
          : "<tr><td colspan='8'>Nenhum provedor observado ainda.</td></tr>";
        if (key) await loadBudget(headers);
      }

      document.querySelector("#toolbar").addEventListener("submit", (event) => {
        event.preventDefault();
        load().catch((error) => { statusNode.textContent = String(error); });
      });
      document.querySelector("#reset").addEventListener("click", async () => {
        const key = keyInput.value.trim();
        const response = await fetch("/v1/gateway/stats/reset", {
          method: "POST",
          headers: key ? { authorization: "Bearer " + key } : {}
        });
        statusNode.textContent = response.ok ? "Contadores zerados." : "Nao foi possivel zerar (HTTP " + response.status + ").";
        if (response.ok) await load();
      });
      load().catch((error) => { statusNode.textContent = String(error); });
      setInterval(() => { load().catch(() => undefined); }, 2000);
    </script>
  </body>
</html>
`;

/** O campo da chave só vem preenchido quando a chave de demonstração está de fato em uso. */
export function renderDashboard(defaultKey: string): string {
  const escaped = defaultKey.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
  return dashboardHtml.replace("__DEFAULT_KEY__", escaped);
}
