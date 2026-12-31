# Cold Message Agent (`lead-outreach`)

Agente autônomo de prospecção local focado em **Instagram DM** (com suporte legado a **Facebook Pages** apenas para encerrar follow-ups existentes ou URL única explícita), orientado pela skill [`.agents/skills/lead-outreach/SKILL.md`](.agents/skills/lead-outreach/SKILL.md) e acelerado por scripts em **Playwright (`playwright-core`)** rodando em segundo plano (`headless: true`).

O agente encontra negócios locais por nicho e região, analisa apenas a **bio/cabeçalho** em segundos (sem abrir posts), descarta automaticamente quem já tem site próprio, escreve uma primeira abordagem curta e natural oferecendo uma **prévia gratuita de homepage** (com foco em aparecer no Google na região do negócio), segue o perfil, envia a DM e registra tudo em `outreach-log.csv`.

---

## Funcionalidades

- **Três modos de operação:**
  - **Perfil único:** você envia uma URL do Instagram ou Facebook Page e o agente valida, escreve, segue, envia e registra.
  - **Prospecção diária (nicho + região):** você informa nicho, região e meta do dia; o agente quebra regiões amplas (como estados/países) em cidades locais ou **DDDs locais nos EUA** (ex.: `916, 559, 661, 408, 626`), dobrando a taxa de aproveitamento (~35–40% por scan) ao encontrar prestadores independentes sem site.
  - **Follow-up inteligente:** verifica conversas vencidas (`next_followup_date <= hoje`), destaca qualquer resposta humana real antes de enviar e dispara Follow-up 1 (Dia +3) e Follow-up 2 (Dia +7).
- **Scan rápido só de bio via Playwright (headless):**
  - Roda invisível em segundo plano sem abrir janela nem roubar o foco do computador.
  - Lê apenas cabeçalho + bio (~2s por perfil, sem clicar em posts).
  - Expande bios cortadas (`mais` / `more`), ignora contas privadas e exige botão de mensagem disponível.
- **Filtro automático de site na bio:**
  - Detecta tanto links clicáveis (`l.instagram.com` / `l.facebook.com`) quanto domínios escritos em texto puro na bio.
  - Descarta e registra automaticamente (`skipped_has_website`) quem já possui site próprio.
  - Mantém elegíveis perfis sem link ou com apenas agregadores/redes (`linktr.ee`, WhatsApp, `g.page`, `threads.com`, Yelp etc.).
- **Mensagens personalizadas e orientadas a valor ("Show, don't sell"):**
  - Escritas no idioma da bio do lead, entre **40 e 60 palavras** e até **3 parágrafos curtos**.
  - Abertura baseada em um detalhe concreto da bio (serviços, especialidade, cidade).
  - Quebra a resistência de venda (*"Instead of pitching you..."* / *"No strings attached"*) e torna a prévia tangível: serviços reais, páginas locais por cidade para aparecer no **Google e em buscas por IA**, e botões rápidos de ligação e orçamento no topo (sem jargões como *SEO/AEO/CRO* e sem prometer ranking).
  - **Sem emojis**, sem links, sem preços, sem travessões de pausa e com variação real entre leads.
- **Seguir + envio seguro como mensagem única:**
  - Checa o histórico real da conversa (inclusive no mini-chat flutuante do Instagram) **antes** de qualquer ação; se já houver mensagem anterior, pula sem seguir nem enviar (`skipped_already_messaged`).
  - Quando a conversa está vazia, clica em **Seguir / Follow** (apenas se ainda não estiver seguindo) e envia a DM inteira como **uma única mensagem** (`Shift+Enter` para quebras de parágrafo).
  - **Validação pós-envio de privacidade:** detecta automaticamente banners do Instagram exibidos apenas após o envio (*"This account can't receive your message because they don't allow new message requests from everyone"* e equivalentes em PT-BR), registrando como `skipped_dm_restricted` sem agendar follow-ups falsos.
- **Rodadas automáticas espaçadas (metas > 10/dia):**
  - Divide metas maiores (25, 30, 40, 50/dia) em lotes de **até 10 DMs** com **1h30 de intervalo (`5400s`)** via timer automático, rodando **exclusivamente no Instagram** para novas prospecções frias.
- **Follow-up inteligente e orientado a valor (Dia +3 e Dia +7):**
  - Checa cada conversa vencida (`next_followup_date <= hoje`) antes de enviar e classifica em 4 cenários: **silêncio total** (envia), **apenas auto-reply genérico** sem réplica sua (envia), **você já replicou manualmente** (encerra como `done`), ou **resposta humana real aguardando você** (não envia follow-up cego e destaca no topo do relatório com o texto exato do lead).
  - Envia até 2 follow-ups complementares sem repetir a 1ª DM (**35–48 palavras**, sem jargões como *SEO/AEO/CRO*):
    - **Dia +3 (Follow-up 1 — Zero-Friction "30-Second Phone Link"):** remove o atrito de ligação comercial (*"sem call, só um link pra ver no celular em 30 segundos"*) e destaca como clientes buscando no Google e em buscas por IA na cidade podem ligar direto para o negócio.
    - **Dia +7 (Follow-up 2 — Respectful Final Close + Open Door):** fechamento respeitoso (*"última mensagem"*) deixando a porta aberta sem compromisso (*"só responder yes quando quiser"*), encerrando automaticamente como `done`.
- **Travas de segurança contra bloqueios:**
  - Se surgir login wall, CAPTCHA ou aviso de limite (*"Try Again Later"* / ação bloqueada), o agente **para imediatamente**, não tenta burlar o desafio, **não agenda a próxima rodada** e notifica no chat.
- **Histórico persistente (`outreach-log.csv`):**
  - Todos os perfis verificados (enviados e pulados) ficam salvos em CSV para evitar retrabalho e abordagens duplicadas em dias seguintes.

---

## Estrutura do Projeto

```text
cold-message-agent/
├── .agents/
│   └── skills/
│       └── lead-outreach/
│           └── SKILL.md          # Regras completas do agente, estilo e limites
├── scripts/
│   ├── lib.mjs                   # Utilitários: Chrome persistente, CSV, filtro de site, auto-reply e detector de bloqueio
│   ├── login.mjs                 # Abre Chrome visível para login único no Instagram e Facebook
│   ├── scan.mjs                  # Scanner Playwright só de bio (busca + filtro + JSON de saída)
│   ├── followup-scan.mjs         # Scanner de follow-ups vencidos (classifica conversas em 4 cenários)
│   └── send.mjs                  # Trava de destinatário, Follow, envio da DM (1º contato e `--followup`) e gravação no CSV
├── NICHE-ROADMAP.md              # Roadmap de nichos de alto ticket (3 tiers) e playbook de busca por DDD
├── outreach-log.example.csv      # Modelo de cabeçalho do log (versionado)
├── outreach-log.csv              # Log local de leads analisados/enviados (não versionado)
├── package.json                  # Dependências e scripts npm
├── .gitignore                    # Ignora node_modules/, .playwright-profile/, .tmp/, outreach-log.csv e .env*
├── .playwright-profile/          # Sessão persistente local do Chrome (não versionada)
└── .tmp/                         # Payloads temporários de scan/envio de cada rodada (não versionada)
```

---

## Pré-requisitos e Instalação

- **Node.js** 18+ (testado em `v24.14.0`)
- **Google Chrome** instalado localmente (`playwright-core` usa o Chrome do sistema via `channel: 'chrome'`, sem baixar binário extra)

Instale as dependências na raiz do projeto:

```bash
npm install
```

---

## Configuração Inicial

1. **Ajuste os dados da agência (se necessário)** em [`.agents/skills/lead-outreach/SKILL.md`](.agents/skills/lead-outreach/SKILL.md) na seção `## Settings`:
   - `AGENCY` — nome da agência
   - `SENDER_NAME` — nome de quem assina a abordagem
   - `FREE_PREVIEW` — oferta principal da prévia gratuita
   - `DEFAULT_BATCH_LIMIT` — limite por rodada (padrão: `10`)
   - `BATCH_INTERVAL_SECONDS` — intervalo entre rodadas em planos diários (padrão: `5400` = 1h30)

2. **Faça o login único no perfil persistente do Playwright:**

```bash
npm run login -- --wait 300
```

Uma janela visível do Chrome abrirá com as abas do **Instagram** e do **Facebook**. Faça login nas duas contas uma única vez; a sessão ficará salva em `.playwright-profile/` e todas as execuções futuras (`scan.mjs` e `send.mjs`) rodarão automaticamente em segundo plano (`headless: true`).

---

## Como Usar

### 1. Pelo chat com o agente autônomo (modo principal)

Basta enviar um comando natural no chat:

- **Perfil único:**
  ```text
  https://www.instagram.com/nomedonegocio/
  ```
- **Rodada única (até 10 DMs):**
  ```text
  Hoje vamos prospectar o nicho Roofing no Texas, 10 DMs no Instagram.
  ```
- **Plano diário automático (várias rodadas com 1h30 de intervalo — somente Instagram):**
  ```text
  Hoje vamos prospectar o nicho Landscaping na região da California, meta de 25 DMs.
  ```
- **Follow-ups vencidos do dia (Dia +3 e Dia +7):**
  ```text
  Rodar follow-ups de hoje
  ```

> **Nota:** em planos com múltiplas rodadas agendadas, mantenha o computador ligado e o Antigravity aberto para que os timers disparem automaticamente nos horários previstos.

### 2. Executando os scripts diretamente via CLI (opcional)

- **Escanear perfis por nicho e cidades/DDDs (Instagram ou Facebook):**
  ```bash
  # Exemplo de alto aproveitamento nos EUA usando DDDs locais:
  node scripts/scan.mjs \
    --platform instagram \
    --niche "landscaping" \
    --region "California" \
    --cities "916,559,661,209,925,805,760,951" \
    --target 15 \
    --max 40 \
    --out .tmp/batch-scan.json
  ```
- **Escanear uma única URL:**
  ```bash
  node scripts/scan.mjs --url "https://www.instagram.com/nomedonegocio/" --out .tmp/single.json
  ```
- **Enviar DMs a partir de um JSON preparado:**
  ```bash
  node scripts/send.mjs --in .tmp/batch-send.json
  ```
- **Simular checagem de histórico sem seguir nem enviar (`--dry-run`):**
  ```bash
  node scripts/send.mjs --in .tmp/batch-send.json --dry-run
  ```
- **Inspecionar follow-ups vencidos (sem enviar):**
  ```bash
  node scripts/followup-scan.mjs --out .tmp/followup-scan.json
  ```
- **Enviar follow-ups preparados e atualizar estágio no CSV:**
  ```bash
  node scripts/send.mjs --followup --in .tmp/followup-send.json
  ```

---

## Formato do `outreach-log.csv`

| Coluna | Descrição |
|---|---|
| `date` | Data da abordagem/análise (`YYYY-MM-DD`) |
| `niche` | Nicho prospectado |
| `region` | Região alvo |
| `platform` | `instagram` ou `facebook` |
| `handle_or_page` | `@handle` do Instagram ou slug/ID da Página do Facebook |
| `profile_url` | URL normalizada do perfil |
| `location` | Cidade/região identificada na bio |
| `status` | Resultado final do lead (ver tabela abaixo) |
| `website_found` | URL do site encontrado (quando pulado por já ter site) |
| `hook_used` | Detalhe da bio usado para personalizar a abertura |
| `message_sent` | Texto exato da última mensagem enviada |
| `display_name` | Nome exibido do perfil/página (usado na trava de destinatário) |
| `followup_stage` | Estágio atual do follow-up (`0`, `1`, `done`) |
| `last_contact_date` | Data do último envio (`YYYY-MM-DD`) |
| `next_followup_date` | Próxima data prevista para follow-up (Dia +3 após 1º envio, +4 dias após FU1) |
| `replied` | Status de resposta (`no`, `auto_reply`, `yes`) |

**Valores possíveis de `status`:**
- `sent` — perfil seguido (se ainda não seguia) e DM confirmada na conversa.
- `skipped_has_website` — pulado porque já possui site próprio na bio.
- `skipped_already_messaged` — pulado porque já havia histórico de mensagens na conversa.
- `skipped_dm_restricted` — pulado porque a conta é privada ou não aceita DM de não-seguidores.
- `skipped_insufficient_info` — pulado porque a bio não tinha informações suficientes para personalização honesta.
- `stopped_block` — execução interrompida imediatamente por login wall, CAPTCHA ou aviso de limite da plataforma.

---

## Boas Práticas de Volume e Aquecimento

Para reduzir o risco de bloqueios temporários na conta do Instagram:

- **Novas prospecções rodam exclusivamente no Instagram** (Facebook Pages permanece nos scripts apenas para concluir os follow-ups já iniciados ou abordagens pontuais sob demanda).
- **Respeite o espaçamento entre lotes:** máximo de **10 DMs por lote** com **1h30 (`5400s`)** de intervalo entre rodadas.
- **Sugestão de rampa semanal (Instagram):**
  - **Semana 1:** 20–25 novos DMs/dia (ex.: `10 + 5 + 10`)
  - **Semana 2:** 25–30/dia
  - **Semana 3+:** subir gradualmente apenas se a conta estiver sem nenhum aviso (ou dividir em uma segunda conta aquecida)
- **Respeite os alertas:** se aparecer qualquer aviso de limite ou CAPTCHA, pare imediatamente e pause a conta por 24h antes de retomar.
