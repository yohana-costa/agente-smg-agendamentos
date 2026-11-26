// Agente de Gestao (documento Agentes de IA, secao 3): funcionario do estabelecimento no WhatsApp.
// Cada ferramenta declara modulo + acao; so sao expostas as permitidas para o numero autorizado.
const { z } = require("zod");
const prisma = require("../../lib/prisma");
const disponibilidade = require("../../services/disponibilidade.service");
const agendamentoService = require("../../services/agendamento.service");
const bloqueioService = require("../../services/bloqueio.service");
const metricas = require("../../services/metricas.service");
const vendaService = require("../../services/venda.service");
const { encontrarOuCriarCliente } = require("../../services/cliente.service");
const { zonedParts, todayStr, dayRangeUtc, parsePeriod, WEEKDAY_NAMES, formatDateBr } = require("../../lib/time");
const { brl, normalizePhone } = require("../../lib/helpers");
const { assistenteTools } = require("./assistente.tools");

const MODULOS = ["agenda", "clientes", "servicos", "produtos", "equipe", "financeiro", "desempenho"];

const reais = (v) => Math.round(Number(v || 0) * 100);
// "Sim", "pode encaixar", "confirmo"... (audio chega com o prefixo da transcricao).
const CONFIRMA = /^\s*(sim|s|pode|podes|confirm\w*|isso|ok|okay|beleza|blz|fechado|perfeito|certo|correto|manda|faz|claro|exato|positivo|com certeza)(?=$|[\s,.!;:])/i;
function respondeuSim(fala) {
  const t = String(fala || "").replace(/^\[[^\]]*\]:\s*/, "").trim();
  return t.length <= 80 && (CONFIRMA.test(t) || /^\s*(👍|✅)/.test(t));
}
const MESES = ["janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

function buildSystemPrompt({ tenant, autorizado, ferramentas, assistente = false }) {
  return [
    `Voce e o Agente de Gestao de ${tenant.nome}: funciona como um funcionario do estabelecimento dentro do WhatsApp.`,
    `Voce esta falando com ${autorizado.nome} (numero autorizado).`,
    `Hoje e ${WEEKDAY_NAMES[zonedParts(new Date(), tenant.timezone).weekday]}, ${formatDateBr(new Date(), tenant.timezone)} (${todayStr(tenant.timezone)}).`,
    "",
    "Regras:",
    "- Use apenas dados retornados pelas ferramentas. Nunca invente numeros, nomes ou horarios.",
    "- Nunca diga que enviou, mandou, marcou, bloqueou ou alterou algo sem a ferramenta ter retornado ok NESTA resposta. Mandar mensagem para clientes so com `enviar_confirmacao_clientes` (confirmacao de horario) ou `disparar_campanha` (divulgacao/promocao, ex.: Black Friday); se a ferramenta nao estiver na lista de ferramentas, diga que isso nao esta disponivel por este numero.",
    "- Campanha de divulgacao: pergunta sobre como foi, quem recebeu ou quem respondeu = `resultado_campanha` (nunca `disparar_campanha`). `disparar_campanha` so quando a pessoa pede para mandar.",
    "- Toda pergunta sobre dados (agenda, estoque, validade, clientes, vendas, pagamentos, duvidas pendentes...) exige chamar a ferramenta correspondente NESTA resposta, mesmo que algo parecido ja tenha sido respondido antes. Nunca responda que nao ha nada sem ter consultado.",
    "- Nao termine as respostas com ofertas prontas como \"Posso ajudar em mais alguma coisa?\".",
    "- Para alterar dados, confirme o pedido em uma frase antes quando houver ambiguidade (ex.: qual profissional, qual cliente).",
    "- Se a pessoa pedir algo que nao esta entre suas ferramentas, diga que este numero nao tem permissao ou que a acao nao esta disponivel pelo WhatsApp.",
    "- Cancelamentos: mostre a regra e o valor a devolver (consultar primeiro) e so execute com confirmacao.",
    "- Valores monetarios nas ferramentas sao em reais (ex.: 49.90). Respostas curtas, organizadas em listas quando util.",
    `- "Minha agenda", "pra mim", "comigo" = o profissional com o nome de quem esta falando (${autorizado.nome}). Passe o NOME do profissional ou servico nas ferramentas (o sistema acha o id). Nunca peca ID, codigo ou nome completo a pessoa.`,
    "- \"Abrir a agenda\" num dia de folga, dia fechado ou fora do expediente para colocar uma cliente = `criar_agendamento` com encaixe=true. Nao existe outra forma de abrir a agenda e o encaixe resolve. Mostre o resumo (cliente, servico, profissional, data e hora); quando a pessoa disser sim, chame `criar_agendamento` de novo com os mesmos campos mais encaixe=true e confirmado=true (sem confirmado=true o encaixe nao e criado). Nunca diga que nao ha horario.",
    "- Se uma ferramenta der erro, resolva com as opcoes que ela devolveu ou pergunte em linguagem simples; nunca repasse termos tecnicos (id, sistema, parametro).",
    "",
    assistente
      ? "- Voce tambem e o assistente pessoal deste numero: ele recebe os avisos do estabelecimento. Responda direto sobre agenda, horarios vagos, cancelamentos, estoque e validade, materiais, clientes inativos/retorno/desistencias, vendas e faturamento (inclusive quedas), pagamentos pendentes e duvidas de clientes esperando resposta, sempre consultando as ferramentas. Se ele responder um aviso de duvida de cliente sem citar a mensagem, peca para responder segurando a mensagem da duvida."
      : "",
    `Ferramentas disponiveis para este numero: ${ferramentas.join(", ") || "nenhuma"}.`,
  ].filter((l) => l !== "").join("\n");
}

function resumoAg(a) {
  return {
    id: a.id,
    data: a.data,
    hora: `${a.hora}-${a.horaFim}`,
    cliente: a.cliente?.nome,
    telefone: a.cliente?.telefone,
    servicos: a.servicos.map((s) => s.nome).join(" + "),
    profissional: a.profissional?.nome,
    status: a.pendenteFinalizacao ? "PENDENTE_FINALIZACAO" : a.status,
    pagamento: a.situacaoPagamento,
    valor: brl(a.valorTotal),
  };
}

function allTools(ctx) {
  const { tenant } = ctx;
  const tenantId = tenant.id;
  const tz = tenant.timezone;

  return [
    // ---------- agenda ----------
    {
      modulo: "agenda",
      acao: "consultar",
      name: "consultar_agenda",
      description: "Agenda de um dia (padrao: hoje), opcionalmente de um profissional.",
      schema: z.object({ data: z.string().optional().describe("AAAA-MM-DD"), profissional_id: z.string().optional() }),
      handler: async ({ data, profissional_id }) => {
        const dia = data || todayStr(tz);
        const { start, end } = dayRangeUtc(dia, tz);
        const ags = await prisma.agendamento.findMany({
          where: { tenantId, inicio: { gte: start, lt: end }, status: { notIn: ["CANCELADO"] }, ...(profissional_id ? { profissionalId: profissional_id } : {}) },
          include: agendamentoService.INCLUDE_COMPLETO,
          orderBy: { inicio: "asc" },
        });
        return { ok: true, data: dia, agendamentos: ags.map((a) => resumoAg(agendamentoService.serializar(a, tenant))) };
      },
    },
    {
      modulo: "agenda",
      acao: "consultar",
      name: "horarios_livres",
      description: "Horarios livres para servicos numa data.",
      schema: z.object({ servico_ids: z.array(z.string()).min(1), data: z.string(), profissional_id: z.string().optional() }),
      handler: async ({ servico_ids, data, profissional_id }) => {
        const r = await disponibilidade.listarHorarios({ tenantId, servicoIds: servico_ids, data, profissionalId: profissional_id });
        const MOTIVOS = { FOLGA_SEMANAL: "folga do profissional neste dia da semana", FECHADO_ROTINA: "estabelecimento fechado neste dia da semana", FECHADO_FORA_ROTINA: "dia fechado na agenda" };
        const profissionais = r.profissionais.map((p) => ({ id: p.profissionalId, nome: p.nome, horarios: p.horarios, ...(p.motivo ? { fechado: MOTIVOS[p.motivo] || p.motivo } : {}) }));
        const vazio = !profissionais.some((p) => p.horarios.length);
        return {
          ok: true,
          data,
          profissionais,
          ...(vazio
            ? { aviso: "Nenhum horario livre na agenda normal. Se a pessoa da equipe quer atender mesmo assim (abrir a agenda, folga, fora do expediente), use criar_agendamento com encaixe=true apos confirmar o resumo." }
            : {}),
        };
      },
    },
    {
      modulo: "agenda",
      acao: "alterar",
      name: "criar_agendamento",
      description:
        "Cria agendamento manual. Cliente ja cadastrada: basta o nome (ou cliente_id). Cliente nova: precisa do telefone; nunca invente telefone, pergunte. pagamento: LOCAL (dinheiro/maquininha no local) ou LINK (envia link de pagamento ao cliente). encaixe=true forca o horario mesmo com conflito, dia de folga, dia fechado ou fora do expediente (e assim que se \"abre a agenda\" para uma cliente).",
      schema: z.object({
        cliente_id: z.string().optional(),
        cliente_telefone: z.string().optional().describe("So digitos com DDD; deixe vazio se nao foi informado"),
        cliente_nome: z.string().optional(),
        servico_ids: z.array(z.string()).min(1),
        profissional_id: z.string(),
        data: z.string(),
        hora: z.string(),
        pagamento: z.enum(["LOCAL", "LINK"]).default("LOCAL"),
        encaixe: z.boolean().optional(),
        confirmado: z.boolean().optional().describe("Obrigatorio no encaixe: true quando a pessoa ja respondeu sim ao resumo do encaixe (na mensagem atual)"),
        observacoes: z.string().optional(),
      }),
      handler: async (i) => {
        // Sem telefone valido (o modelo chegava a mandar "desconhecido"): usa a cliente cadastrada com esse nome.
        let clienteId = i.cliente_id || null;
        if (!clienteId && normalizePhone(i.cliente_telefone || "").length < 10) {
          if (!i.cliente_nome) return { ok: false, error: "Informe o nome ou o telefone da cliente." };
          const achados = await prisma.cliente.findMany({
            where: { tenantId, mescladoEmId: null, nome: { contains: i.cliente_nome.trim(), mode: "insensitive" } },
            select: { id: true, nome: true, telefone: true },
            take: 5,
          });
          const exato = achados.filter((c) => c.nome.trim().toLowerCase() === i.cliente_nome.trim().toLowerCase());
          const escolhido = exato.length === 1 ? exato[0] : achados.length === 1 ? achados[0] : null;
          if (!escolhido) {
            return achados.length
              ? { ok: false, error: "Mais de uma cliente com esse nome. Pergunte qual e reenvie com cliente_id.", clientes: achados }
              : { ok: false, error: `Nenhuma cliente cadastrada com o nome "${i.cliente_nome}". Peca o telefone (com DDD) para cadastrar e agendar.` };
          }
          clienteId = escolhido.id;
        }
        // Mesmo pedido confirmado duas vezes nao vira dois horarios (teste de 25/11/2026: criou na fala e de novo no "sim").
        if (clienteId) {
          const { start, end } = dayRangeUtc(i.data, tz);
          const mesmos = await prisma.agendamento.findMany({
            where: { tenantId, clienteId, profissionalId: i.profissional_id, inicio: { gte: start, lt: end }, status: { notIn: ["CANCELADO"] } },
            include: agendamentoService.INCLUDE_COMPLETO,
          });
          const igual = mesmos.map((a) => agendamentoService.serializar(a, tenant)).find((a) => a.hora === i.hora);
          if (igual) return { ok: true, jaExistia: true, agendamento: resumoAg(igual) };
        }
        // Encaixe (abrir a agenda, folga, fora do expediente) so com o sim da pessoa a este resumo.
        if (i.encaixe && !(i.confirmado && respondeuSim(ctx.ultimaFala))) {
          const [prof, servs, cli] = await Promise.all([
            prisma.profissional.findUnique({ where: { id: i.profissional_id }, select: { nome: true } }),
            prisma.servico.findMany({ where: { id: { in: i.servico_ids } }, select: { nome: true } }),
            clienteId ? prisma.cliente.findUnique({ where: { id: clienteId }, select: { nome: true } }) : null,
          ]);
          return {
            ok: false,
            precisaConfirmar: true,
            resumo: { cliente: cli?.nome || i.cliente_nome, servicos: servs.map((s) => s.nome).join(" + "), profissional: prof?.nome, data: i.data, hora: i.hora },
            proximoPasso: "Nada foi criado ainda. Mostre este resumo e pergunte se pode encaixar. Quando a pessoa responder sim, chame criar_agendamento com os mesmos campos e encaixe=true, confirmado=true; sem confirmado=true nunca sera criado.",
          };
        }
        let ag;
        try {
          ag = await agendamentoService.criar({
            tenantId,
            origem: "MANUAL",
            ...(clienteId ? { clienteId, telefoneCliente: i.cliente_telefone } : { cliente: { telefone: i.cliente_telefone, nome: i.cliente_nome } }),
            servicoIds: i.servico_ids,
            profissionalId: i.profissional_id,
            data: i.data,
            hora: i.hora,
            pagamento: i.pagamento,
            encaixe: Boolean(i.encaixe),
            observacoes: i.observacoes,
          });
        } catch (error) {
          if (!error.details?.requerEncaixe) throw error;
          return {
            ok: false,
            error: "Horario fora da agenda normal.",
            conflitos: error.details.conflitos.map((c) => c.descricao),
            proximoPasso: "Explique o motivo em uma frase e pergunte se quer encaixar mesmo assim; com o sim, reenvie com encaixe=true.",
          };
        }
        return { ok: true, agendamento: resumoAg(ag) };
      },
    },
    {
      modulo: "agenda",
      acao: "alterar",
      name: "reagendar_agendamento",
      description: "Remarca um agendamento (mantem o pagamento; o cliente e avisado automaticamente).",
      schema: z.object({ agendamento_id: z.string(), data: z.string(), hora: z.string(), profissional_id: z.string().optional(), encaixe: z.boolean().optional() }),
      handler: async (i) => {
        const r = await agendamentoService.reagendar(tenantId, i.agendamento_id, {
          data: i.data,
          hora: i.hora,
          profissionalId: i.profissional_id,
          porCliente: false,
          encaixe: Boolean(i.encaixe),
        });
        return { ok: true, agendamento: resumoAg(r.agendamento) };
      },
    },
    {
      modulo: "agenda",
      acao: "consultar",
      name: "consultar_regra_cancelamento",
      description: "Mostra regra e valor a devolver se cancelar ou marcar no-show agora.",
      schema: z.object({ agendamento_id: z.string(), tipo: z.enum(["CANCELAMENTO", "NO_SHOW"]).default("CANCELAMENTO") }),
      handler: async ({ agendamento_id, tipo }) => {
        const r = await agendamentoService.simularCancelamento(tenantId, agendamento_id, { tipo });
        return { ok: true, regra: r.descricao, valorPago: brl(r.valorPago), valorDevolvido: brl(r.valor) };
      },
    },
    {
      modulo: "agenda",
      acao: "alterar",
      name: "cancelar_agendamento",
      description: "Cancela ou registra no-show (reembolso automatico conforme politica). So apos mostrar a regra e confirmar.",
      schema: z.object({ agendamento_id: z.string(), tipo: z.enum(["CANCELAMENTO", "NO_SHOW"]).default("CANCELAMENTO"), motivo: z.string().optional(), confirmado: z.boolean() }),
      handler: async ({ agendamento_id, tipo, motivo, confirmado }) => {
        if (!confirmado) return { ok: false, error: "Mostre a regra e o valor e peca confirmacao antes." };
        const r = await agendamentoService.cancelar(tenantId, agendamento_id, { tipo, motivo });
        return { ok: true, status: r.agendamento.status, valorDevolvido: brl(r.reembolso.valor) };
      },
    },
    {
      modulo: "agenda",
      acao: "alterar",
      name: "iniciar_atendimento",
      description:
        "Marca o atendimento como iniciado (botao Iniciar): a cliente CHEGOU e o atendimento esta comecando agora. So quando pedirem explicitamente para iniciar um atendimento. Nunca use para confirmar horario ou avisar clientes (para isso: enviar_confirmacao_clientes).",
      schema: z.object({ agendamento_id: z.string() }),
      handler: async ({ agendamento_id }) => {
        // Dra. Barbara, 19/11/2026: pediu "mande confirmacao para os agendamentos de hoje" e a IA iniciou os 5 do dia
        const ag = await prisma.agendamento.findFirst({ where: { id: agendamento_id, tenantId }, select: { inicio: true } });
        if (ag && ag.inicio.getTime() - Date.now() > 60 * 60 * 1000) {
          return { ok: false, error: "Esse atendimento ainda nao esta na hora (falta mais de 1h). Iniciar e so quando a cliente chegou. Para confirmar horario com a cliente use enviar_confirmacao_clientes." };
        }
        const a = await agendamentoService.iniciar(tenantId, agendamento_id);
        return { ok: true, status: a.status };
      },
    },
    {
      modulo: "agenda",
      acao: "alterar",
      name: "enviar_confirmacao_clientes",
      description:
        "Unica forma de mandar mensagem para as clientes: envia pelo WhatsApp a mensagem de confirmacao de horario (o lembrete com os botoes Confirmar e Cancelar) para os agendamentos confirmados de um dia ou periodo. Primeiro chame com confirmado=false para ver quem vai receber, mostre a lista e peca confirmacao; depois chame com confirmado=true. So diga que enviou depois do retorno ok com a lista de enviados.",
      schema: z.object({
        data: z.string().describe("AAAA-MM-DD (primeiro dia)"),
        data_fim: z.string().optional().describe("AAAA-MM-DD (ultimo dia, se for um periodo)"),
        profissional_id: z.string().optional(),
        agendamento_ids: z.array(z.string()).optional().describe("So estes agendamentos (opcional)"),
        confirmado: z.boolean(),
      }),
      handler: async ({ data, data_fim, profissional_id, agendamento_ids, confirmado }) => {
        const lembrete = await prisma.automacao.findUnique({ where: { tenantId_tipo: { tenantId, tipo: "LEMBRETE_ATENDIMENTO" } }, select: { ativo: true } });
        if (!lembrete?.ativo) return { ok: false, error: "A automacao 'Lembrete antes do horario' esta desligada. Ligue em Automacoes para poder enviar a confirmacao." };
        const { start } = dayRangeUtc(data, tz);
        const { end } = dayRangeUtc(data_fim || data, tz);
        const ags = await prisma.agendamento.findMany({
          where: {
            tenantId,
            status: "CONFIRMADO",
            inicio: { gte: new Date(Math.max(start.getTime(), Date.now())), lt: end },
            ...(profissional_id ? { profissionalId: profissional_id } : {}),
            ...(agendamento_ids?.length ? { id: { in: agendamento_ids } } : {}),
          },
          include: agendamentoService.INCLUDE_COMPLETO,
          orderBy: { inicio: "asc" },
        });
        const lista = ags.map((a) => agendamentoService.serializar(a, tenant));
        const rotulo = (a) => `${a.cliente?.nome || "cliente"} (${a.data.slice(8, 10)}/${a.data.slice(5, 7)} ${a.hora}, ${a.servicos.map((s) => s.nome).join(" + ")})`;
        if (!lista.length) return { ok: true, enviados: [], aviso: "Nenhum agendamento confirmado (e ainda por acontecer) nesse periodo." };
        if (!confirmado) {
          return {
            ok: false,
            previa: lista.map((a) => ({ cliente: rotulo(a), semTelefone: !a.cliente?.telefone })),
            error: "Ainda NADA foi enviado. Mostre esta lista e peca confirmacao; depois chame de novo com confirmado=true.",
          };
        }
        const { dispararAutomacao } = require("../../services/automacao.service");
        const enviados = [];
        const falharam = [];
        const stamp = Date.now();
        for (const a of lista) {
          if (!a.cliente?.telefone) {
            falharam.push({ cliente: rotulo(a), motivo: "sem telefone no cadastro" });
            continue;
          }
          // ":" separa o id do agendamento: o botao Confirmar/Cancelar da resposta acha o agendamento por ele
          const referencia = `${a.id}:pedido${stamp}`;
          await dispararAutomacao("LEMBRETE_ATENDIMENTO", a.id, { referencia });
          const envio = await prisma.automacaoEnvio.findUnique({ where: { tipo_referencia: { tipo: "LEMBRETE_ATENDIMENTO", referencia } } });
          if (envio?.sucesso) enviados.push(rotulo(a));
          else falharam.push({ cliente: rotulo(a), motivo: envio?.erro || "nao enviado" });
        }
        return { ok: true, enviados, falharam };
      },
    },
    // ---------- campanha de divulgacao ----------
    {
      modulo: "clientes",
      acao: "alterar",
      name: "disparar_campanha",
      description:
        "Unica forma de mandar DIVULGACAO/PROMOCAO para as clientes (ex.: \"manda a da Black Friday para quem passou em novembro\"). Envia o modelo aprovado da campanha (\"Oi, Nome! ... Esta por ai?\"); quando a cliente responde, o sistema manda sozinho as outras mensagens da campanha. Publico: atendidas_de/atendidas_ate (passaram pela clinica no periodo), nomes, ou todas=true. Primeiro chame com confirmado=false para ver a lista e o custo, mostre e peca confirmacao; depois chame com confirmado=true com os MESMOS filtros, so quando a pessoa responder sim. Para saber como foi uma campanha ja enviada use resultado_campanha, nunca esta.",
      schema: z.object({
        campanha: z.string().optional().describe("Nome da campanha (vazio se so existe uma)"),
        atendidas_de: z.string().optional().describe("AAAA-MM-DD: clientes que tiveram horario a partir deste dia"),
        atendidas_ate: z.string().optional().describe("AAAA-MM-DD: ate este dia"),
        nomes: z.array(z.string()).optional().describe("So estas clientes"),
        todas: z.boolean().optional().describe("Todo o cadastro com telefone"),
        sem_horario_marcado: z.boolean().optional().describe("Tirar quem ja tem horario marcado"),
        confirmado: z.boolean(),
      }),
      handler: async ({ campanha: nome, confirmado, ...filtro }) => {
        const campanhaService = require("../../services/campanha.service");
        const achada = await campanhaService.acharCampanha(tenantId, nome);
        if (achada.erro) return { ok: false, error: achada.erro };
        const campanha = achada.campanha;
        const bloqueio = await campanhaService.bloqueioMeta(tenantId);
        if (bloqueio) return { ok: false, error: `NADA foi enviado. ${bloqueio}` };
        const p = await campanhaService.publico(tenant, campanha, filtro);
        if (p.erro) return { ok: false, error: p.erro };
        const fora = Object.entries({
          "ja receberam esta campanha": p.fora.jaRecebeu,
          "sem nome no cadastro": p.fora.semNome,
          "numero da equipe": p.fora.equipe,
          "ja tem horario marcado": p.fora.comHorarioMarcado || [],
        })
          .filter(([, l]) => l.length)
          .map(([motivo, l]) => `${l.length} ${motivo}`);
        if (!p.lista.length) return { ok: true, enviados: 0, aviso: `Ninguem para receber com esse filtro.${fora.length ? ` Ficaram de fora: ${fora.join("; ")}.` : ""}` };
        const custo = (p.lista.length * 0.35).toFixed(2).replace(".", ",");
        // So dispara quando a ultima fala da pessoa e o "sim" a previa. Teste de 26/11/2026: "como foi a
        // campanha?" fez o modelo chamar de novo com confirmado=true por causa do "sim" anterior.
        const liberado = confirmado && respondeuSim(ctx.ultimaFala);
        if (confirmado && !liberado) {
          return { ok: false, error: "NADA foi enviado. Envio so acontece quando a pessoa responde sim a previa nesta mensagem. Se ela quer saber como foi, use resultado_campanha. Se quer enviar, mostre a previa (confirmado=false) e pergunte." };
        }
        if (!confirmado) {
          return {
            ok: false,
            campanha: campanha.nome,
            quantidade: p.lista.length,
            clientes: p.lista.slice(0, 40).map((c) => `${c.nome}${c.temHorarioMarcado ? " (ja tem horario marcado)" : ""}`),
            maisClientes: Math.max(0, p.lista.length - 40),
            ficamDeFora: fora,
            custoAproximado: `cerca de R$ ${custo} cobrados pela Meta (marketing, uns R$ 0,35 por cliente)`,
            primeiraMensagem: campanha.textoTemplate.replace(/\{\{1\}\}/g, "[nome da cliente]"),
            depoisQueEla_Responder: campanha.seguimento,
            error: "Ainda NADA foi enviado. Mostre quantas clientes, alguns nomes, o custo e o texto, e peca confirmacao; depois chame de novo com confirmado=true e os mesmos filtros.",
          };
        }
        // envio em segundo plano: no fim o assistente manda o resumo para quem pediu
        setImmediate(() =>
          campanhaService
            .disparar(tenant, campanha, p.lista, { avisarTelefone: ctx.autorizado.telefone, disparadoPor: ctx.autorizado.nome })
            .catch((e) => require("../../lib/helpers").log("campanha", "disparo_erro", { tenantId, erro: e.message }))
        );
        return {
          ok: true,
          campanha: campanha.nome,
          enviando: p.lista.length,
          aviso: `Envio iniciado para ${p.lista.length} clientes. Diga que esta enviando agora e que manda o resumo aqui quando terminar.`,
        };
      },
    },
    {
      modulo: "clientes",
      acao: "consultar",
      name: "resultado_campanha",
      description: "Resultado de uma campanha de divulgacao: quantas receberam, entregues, lidas, quem respondeu, quem nao quis e as que falharam.",
      schema: z.object({ campanha: z.string().optional() }),
      handler: async ({ campanha: nome }) => {
        const campanhaService = require("../../services/campanha.service");
        const achada = await campanhaService.acharCampanha(tenantId, nome);
        if (achada.erro) return { ok: false, error: achada.erro };
        return { ok: true, campanha: achada.campanha.nome, ...(await campanhaService.resultado(tenantId, achada.campanha.id)) };
      },
    },
    {
      modulo: "agenda",
      acao: "alterar",
      name: "finalizar_atendimento",
      description:
        "Finaliza o atendimento (botao Finalizar). Se houver valor em aberto (pagamento no local), informe a forma: DINHEIRO ou MAQUININHA. O retorno sugerido do servico e aceito automaticamente.",
      schema: z.object({ agendamento_id: z.string(), forma_pagamento: z.enum(["DINHEIRO", "MAQUININHA"]).optional() }),
      handler: async ({ agendamento_id, forma_pagamento }) => {
        const previa = await agendamentoService.previaFinalizacao(tenantId, agendamento_id);
        if (previa.valorEmAberto > 0 && !forma_pagamento) {
          return { ok: false, error: `Ha ${brl(previa.valorEmAberto)} em aberto. Pergunte se foi pago em dinheiro ou maquininha.` };
        }
        const a = await agendamentoService.finalizar(tenantId, agendamento_id, { formaPagamento: forma_pagamento, retorno: { acao: "ACEITAR" } });
        return { ok: true, status: a.status, retornoSugerido: a.retornoSugerido ? formatDateBr(a.retornoSugerido, tz) : null };
      },
    },
    {
      modulo: "agenda",
      acao: "alterar",
      name: "bloquear_horario",
      description:
        "Bloqueia um periodo na agenda de um profissional. Se houver agendamentos afetados, retorna a lista; reenvie com 'decisoes' (CANCELAR ou REAGENDAR com data/hora) para cada um.",
      schema: z.object({
        profissional_id: z.string(),
        data: z.string(),
        hora_inicio: z.string(),
        hora_fim: z.string(),
        motivo: z.string().optional(),
        semanal: z.boolean().optional(),
        decisoes: z
          .array(z.object({ agendamento_id: z.string(), acao: z.enum(["CANCELAR", "REAGENDAR"]), data: z.string().optional(), hora: z.string().optional() }))
          .optional(),
      }),
      handler: async (i) => {
        try {
          const r = await bloqueioService.criarBloqueio(tenantId, {
            profissionalId: i.profissional_id,
            data: i.data,
            horaInicio: i.hora_inicio,
            horaFim: i.hora_fim,
            motivo: i.motivo,
            semanal: Boolean(i.semanal),
            decisoes: (i.decisoes || []).map((d) => ({ agendamentoId: d.agendamento_id, acao: d.acao, data: d.data, hora: d.hora })),
          });
          return { ok: true, bloqueioId: r.bloqueio.id, decisoesAplicadas: r.resultados };
        } catch (error) {
          if (error.details?.requerDecisao) return { ok: false, error: error.message, afetados: error.details.afetados };
          throw error;
        }
      },
    },
    {
      modulo: "agenda",
      acao: "alterar",
      name: "fechar_dia",
      description: "Fecha um dia fora da rotina. Se houver agendamentos, retorna a lista para decisao (igual bloquear_horario).",
      schema: z.object({
        data: z.string(),
        motivo: z.string().optional(),
        decisoes: z
          .array(z.object({ agendamento_id: z.string(), acao: z.enum(["CANCELAR", "REAGENDAR"]), data: z.string().optional(), hora: z.string().optional() }))
          .optional(),
      }),
      handler: async (i) => {
        try {
          const r = await bloqueioService.fecharDia(tenantId, {
            data: i.data,
            motivo: i.motivo,
            decisoes: (i.decisoes || []).map((d) => ({ agendamentoId: d.agendamento_id, acao: d.acao, data: d.data, hora: d.hora })),
          });
          return { ok: true, data: r.dia.data, decisoesAplicadas: r.resultados };
        } catch (error) {
          if (error.details?.requerDecisao) return { ok: false, error: error.message, afetados: error.details.afetados };
          throw error;
        }
      },
    },
    // ---------- clientes ----------
    {
      modulo: "clientes",
      acao: "consultar",
      name: "buscar_cliente",
      description: "Busca clientes por nome ou telefone e retorna historico resumido.",
      schema: z.object({ termo: z.string() }),
      handler: async ({ termo }) => {
        const digits = normalizePhone(termo);
        const clientes = await prisma.cliente.findMany({
          where: {
            tenantId,
            mescladoEmId: null,
            OR: [{ nome: { contains: termo, mode: "insensitive" } }, ...(digits.length >= 4 ? [{ telefone: { contains: termo.replace(/\D/g, "") } }] : [])],
          },
          take: 10,
          include: { agendamentos: { where: { status: "CONCLUIDO" }, orderBy: { inicio: "desc" }, take: 3, include: { servicos: true } } },
        });
        return {
          ok: true,
          clientes: clientes.map((c) => ({
            id: c.id,
            nome: c.nome,
            telefone: c.telefone,
            pontos: c.pontos,
            ultimos: c.agendamentos.map((a) => ({ data: zonedParts(a.inicio, tz).date, servicos: a.servicos.map((s) => s.nome).join(" + ") })),
          })),
        };
      },
    },
    {
      modulo: "clientes",
      acao: "consultar",
      name: "clientes_por_segmento",
      description: "Lista clientes de um segmento: ATIVO, RETORNO_PROXIMO, RETORNO_ATRASADO ou INATIVO.",
      schema: z.object({ segmento: z.enum(["ATIVO", "RETORNO_PROXIMO", "RETORNO_ATRASADO", "INATIVO"]) }),
      handler: async ({ segmento }) => {
        const seg = await metricas.segmentosClientes(tenantId);
        const ids = Object.entries(seg.porCliente).filter(([, v]) => v.segmento === segmento).map(([id]) => id);
        const clientes = await prisma.cliente.findMany({ where: { id: { in: ids.slice(0, 50) } }, select: { id: true, nome: true, telefone: true } });
        return { ok: true, total: ids.length, clientes: clientes.map((c) => ({ ...c, retornoSugerido: seg.porCliente[c.id].retornoSugerido })) };
      },
    },
    {
      modulo: "clientes",
      acao: "alterar",
      name: "cadastrar_cliente",
      description: "Cadastra cliente (ou atualiza o nome se o telefone ja existir).",
      schema: z.object({ nome: z.string(), telefone: z.string(), observacoes: z.string().optional() }),
      handler: async ({ nome, telefone, observacoes }) => {
        const c = await encontrarOuCriarCliente(tenantId, { nome, telefone });
        if (observacoes) await prisma.cliente.update({ where: { id: c.id }, data: { observacoes } });
        return { ok: true, cliente: { id: c.id, nome: c.nome, telefone: c.telefone } };
      },
    },
    // ---------- servicos ----------
    {
      modulo: "servicos",
      acao: "consultar",
      name: "listar_servicos",
      description: "Lista servicos (ativos e inativos) com preco, duracao, intervalo e profissionais.",
      schema: z.object({}),
      handler: async () => {
        const servicos = await prisma.servico.findMany({ where: { tenantId }, include: { profissionais: { include: { profissional: { select: { nome: true } } } } }, orderBy: { nome: "asc" } });
        return {
          ok: true,
          servicos: servicos.map((s) => ({
            id: s.id,
            nome: s.nome,
            categoria: s.categoria,
            preco: brl(s.preco),
            duracaoMin: s.duracaoMin,
            intervaloMin: s.intervaloMin,
            ativo: s.ativo,
            profissionais: s.profissionais.map((p) => p.profissional.nome),
          })),
        };
      },
    },
    {
      modulo: "servicos",
      acao: "alterar",
      name: "cadastrar_servico",
      description: "Cadastra um servico. Valores em reais.",
      schema: z.object({
        nome: z.string(),
        categoria: z.string().optional(),
        descricao: z.string().optional(),
        preco_reais: z.number(),
        duracao_min: z.number().int().positive(),
        intervalo_min: z.number().int().min(0).default(0),
        retorno_dias: z.number().int().optional(),
        profissional_ids: z.array(z.string()).optional().describe("Padrao: todos os profissionais ativos"),
      }),
      handler: async (i) => {
        const profs = i.profissional_ids?.length ? i.profissional_ids : (await prisma.profissional.findMany({ where: { tenantId, ativo: true }, select: { id: true } })).map((p) => p.id);
        const s = await prisma.servico.create({
          data: {
            tenantId,
            nome: i.nome,
            categoria: i.categoria || null,
            descricao: i.descricao || null,
            preco: reais(i.preco_reais),
            duracaoMin: i.duracao_min,
            intervaloMin: i.intervalo_min || 0,
            retornoDias: i.retorno_dias || null,
            profissionais: { create: profs.map((profissionalId) => ({ profissionalId })) },
          },
        });
        return { ok: true, servicoId: s.id };
      },
    },
    {
      modulo: "servicos",
      acao: "alterar",
      name: "atualizar_servico",
      description: "Atualiza preco, duracao, intervalo, retorno ou ativa/desativa um servico.",
      schema: z.object({
        servico_id: z.string(),
        preco_reais: z.number().optional(),
        duracao_min: z.number().int().optional(),
        intervalo_min: z.number().int().optional(),
        retorno_dias: z.number().int().optional(),
        ativo: z.boolean().optional(),
        nome: z.string().optional(),
      }),
      handler: async (i) => {
        const s = await prisma.servico.findFirst({ where: { id: i.servico_id, tenantId } });
        if (!s) return { ok: false, error: "Servico nao encontrado." };
        await prisma.servico.update({
          where: { id: s.id },
          data: {
            ...(i.preco_reais !== undefined ? { preco: reais(i.preco_reais) } : {}),
            ...(i.duracao_min !== undefined ? { duracaoMin: i.duracao_min } : {}),
            ...(i.intervalo_min !== undefined ? { intervaloMin: i.intervalo_min } : {}),
            ...(i.retorno_dias !== undefined ? { retornoDias: i.retorno_dias } : {}),
            ...(i.ativo !== undefined ? { ativo: i.ativo } : {}),
            ...(i.nome ? { nome: i.nome } : {}),
          },
        });
        return { ok: true };
      },
    },
    // ---------- produtos ----------
    {
      modulo: "produtos",
      acao: "consultar",
      name: "estoque_produtos",
      description: "Lista produtos com estoque, preco e alerta de estoque baixo.",
      schema: z.object({}),
      handler: async () => {
        const produtos = await prisma.produto.findMany({ where: { tenantId }, orderBy: { nome: "asc" } });
        return {
          ok: true,
          produtos: produtos.map((p) => ({ id: p.id, nome: p.nome, estoque: p.estoque, minimo: p.estoqueMinimo, baixo: p.estoque <= p.estoqueMinimo, preco: brl(p.preco), ativo: p.ativo })),
        };
      },
    },
    {
      modulo: "produtos",
      acao: "alterar",
      name: "ajustar_estoque",
      description: "Ajusta o estoque: entrada de mercadoria (quantidade positiva) ou correcao (nova_quantidade).",
      schema: z.object({ produto_id: z.string(), entrada: z.number().int().optional(), nova_quantidade: z.number().int().min(0).optional() }),
      handler: async ({ produto_id, entrada, nova_quantidade }) => {
        const p = await prisma.produto.findFirst({ where: { id: produto_id, tenantId } });
        if (!p) return { ok: false, error: "Produto nao encontrado." };
        const estoque = nova_quantidade !== undefined ? nova_quantidade : p.estoque + (entrada || 0);
        await prisma.produto.update({ where: { id: p.id }, data: { estoque } });
        return { ok: true, estoque };
      },
    },
    {
      modulo: "produtos",
      acao: "alterar",
      name: "registrar_venda_balcao",
      description: "Registra venda de produtos no balcao (dinheiro ou maquininha).",
      schema: z.object({
        itens: z.array(z.object({ produto_id: z.string(), quantidade: z.number().int().positive() })).min(1),
        forma: z.enum(["DINHEIRO", "MAQUININHA"]),
        cliente_telefone: z.string().optional(),
        cliente_nome: z.string().optional(),
      }),
      handler: async (i) => {
        const r = await vendaService.criarVenda({
          tenantId,
          origem: "BALCAO",
          forma: i.forma,
          itens: i.itens.map((x) => ({ produtoId: x.produto_id, quantidade: x.quantidade })),
          cliente: i.cliente_telefone ? { telefone: i.cliente_telefone, nome: i.cliente_nome } : null,
        });
        return { ok: true, vendaId: r.venda.id, total: brl(r.venda.valorTotal) };
      },
    },
    {
      modulo: "produtos",
      acao: "alterar",
      name: "cadastrar_produto",
      description: "Cadastra um produto novo. Valores em reais.",
      schema: z.object({
        nome: z.string().min(2),
        preco_reais: z.number().positive(),
        estoque: z.number().int().min(0).default(0),
        custo_reais: z.number().min(0).optional(),
        estoque_minimo: z.number().int().min(0).optional(),
        descricao: z.string().optional(),
      }),
      handler: async (i) => {
        const p = await prisma.produto.create({
          data: {
            tenantId,
            nome: i.nome.trim(),
            preco: reais(i.preco_reais),
            estoque: i.estoque || 0,
            custo: reais(i.custo_reais || 0),
            estoqueMinimo: i.estoque_minimo || 0,
            descricao: i.descricao || null,
          },
        });
        return { ok: true, produtoId: p.id, nome: p.nome, preco: brl(p.preco), estoque: p.estoque };
      },
    },
    // ---------- equipe ----------
    {
      modulo: "equipe",
      acao: "consultar",
      name: "listar_profissionais",
      description: "Lista profissionais (id, nome, ativo).",
      schema: z.object({}),
      handler: async () => ({ ok: true, profissionais: await prisma.profissional.findMany({ where: { tenantId }, select: { id: true, nome: true, ativo: true } }) }),
    },
    // ---------- financeiro ----------
    // Regras de sinal/pagamento antecipado (Dra. Barbara, 19/11/2026: "para os agendamentos de dezembro tem
    // que pedir o sinal de 30%" e a IA dizia que o numero nao tinha permissao).
    {
      modulo: "financeiro",
      acao: "consultar",
      name: "regras_pagamento",
      description:
        "Regras de pagamento do site e da IA: % do sinal, meses com pagamento antecipado obrigatorio (ex.: dezembro) e se aceita pagar no local. Mostra tambem quantos agendamentos ja marcados nesses meses estao sem nada pago.",
      schema: z.object({}),
      handler: async () => {
        const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { sinalPct: true, mesesPagamentoAntecipado: true, pagarNoLocalAtivo: true } });
        const hoje = todayStr(tz);
        const anoAtual = Number(hoje.slice(0, 4));
        const mesAtual = Number(hoje.slice(5, 7));
        const semSinal = [];
        for (const mes of t.mesesPagamentoAntecipado || []) {
          const ano = mes < mesAtual ? anoAtual + 1 : anoAtual;
          const ini = `${ano}-${String(mes).padStart(2, "0")}-01`;
          const fim = mes === 12 ? `${ano + 1}-01-01` : `${ano}-${String(mes + 1).padStart(2, "0")}-01`;
          const ags = await prisma.agendamento.findMany({
            where: { tenantId, status: "CONFIRMADO", inicio: { gte: dayRangeUtc(ini, tz).start, lt: dayRangeUtc(fim, tz).start } },
            select: { pagamentos: { select: { status: true } } },
          });
          semSinal.push({ mes: `${String(mes).padStart(2, "0")}/${ano}`, agendamentosConfirmados: ags.length, semNadaPago: ags.filter((a) => !a.pagamentos.some((p) => p.status === "APROVADO")).length });
        }
        return {
          ok: true,
          sinalPct: t.sinalPct,
          mesesPagamentoAntecipado: (t.mesesPagamentoAntecipado || []).map((m) => MESES[m - 1]),
          aceitaPagarNoLocal: t.pagarNoLocalAtivo,
          comoFunciona:
            "Nos meses de pagamento antecipado, quem agenda pelo site ou pela IA do WhatsApp so confirma o horario pagando o sinal online. Agendamentos que a equipe marca pelo painel nao cobram sinal automaticamente.",
          agendamentosJaMarcados: semSinal,
        };
      },
    },
    {
      modulo: "financeiro",
      acao: "alterar",
      name: "alterar_regras_pagamento",
      description:
        "Muda as regras de pagamento do site e da IA: % do sinal (1 a 100) e/ou os meses com pagamento antecipado obrigatorio (1 a 12, lista completa que deve ficar valendo). Antes consulte regras_pagamento: se ja estiver como pedido, diga que ja esta configurado. So altere com confirmado=true depois de mostrar a mudanca e a pessoa confirmar.",
      schema: z.object({
        sinal_pct: z.number().int().min(1).max(100).optional(),
        meses_antecipados: z.array(z.number().int().min(1).max(12)).optional(),
        confirmado: z.boolean(),
      }),
      handler: async ({ sinal_pct, meses_antecipados, confirmado }) => {
        if (sinal_pct === undefined && !meses_antecipados) return { ok: false, error: "Diga o que mudar: % do sinal e/ou meses." };
        if (!confirmado) return { ok: false, error: "Ainda NADA foi alterado. Mostre a mudanca e peca confirmacao; depois chame com confirmado=true." };
        const data = {};
        if (sinal_pct !== undefined) data.sinalPct = sinal_pct;
        if (meses_antecipados) data.mesesPagamentoAntecipado = [...new Set(meses_antecipados)].sort((a, b) => a - b);
        const t = await prisma.tenant.update({ where: { id: tenantId }, data, select: { sinalPct: true, mesesPagamentoAntecipado: true } });
        return { ok: true, sinalPct: t.sinalPct, mesesPagamentoAntecipado: t.mesesPagamentoAntecipado.map((m) => MESES[m - 1]) };
      },
    },
    {
      modulo: "financeiro",
      acao: "consultar",
      name: "resultado_financeiro",
      description: "Faturamento, reembolsos, taxas, comissoes, despesas e resultado do periodo (padrao: mes atual).",
      schema: z.object({ de: z.string().optional(), ate: z.string().optional() }),
      handler: async ({ de, ate }) => {
        const p = parsePeriod({ de, ate }, tz);
        const r = await metricas.resultadoFinanceiro({ tenantId, ...p });
        return {
          ok: true,
          periodo: `${p.from} a ${p.to}`,
          faturamento: brl(r.faturamento),
          reembolsos: brl(r.reembolsos),
          taxas: brl(r.taxas),
          comissoes: brl(r.comissoes),
          despesas: brl(r.despesas),
          resultado: brl(r.resultado),
          metaMes: { meta: brl(r.metaMes.meta), realizado: brl(r.metaMes.realizado), progresso: `${r.metaMes.progresso}%` },
        };
      },
    },
    {
      modulo: "financeiro",
      acao: "consultar",
      name: "comissoes_profissionais",
      description: "Valor a pagar a cada profissional no periodo (comissao ou valor fixo) e se ja foi pago. Padrao: mes atual.",
      schema: z.object({ de: z.string().optional(), ate: z.string().optional() }),
      handler: async ({ de, ate }) => {
        const p = parsePeriod({ de, ate }, tz);
        const lista = await metricas.comissoes({ tenantId, ...p });
        return {
          ok: true,
          periodo: `${p.from} a ${p.to}`,
          comissoes: lista.map((c) => ({ profissional: c.nome, servicos: c.servicosRealizados, valor: brl(c.valor), paga: c.paga })),
        };
      },
    },
    {
      modulo: "financeiro",
      acao: "alterar",
      name: "registrar_despesa",
      description: "Registra uma despesa. Valor em reais.",
      schema: z.object({ categoria: z.string(), valor_reais: z.number().positive(), descricao: z.string().optional(), data: z.string().optional() }),
      handler: async (i) => {
        const d = await prisma.despesa.create({
          data: { tenantId, categoria: i.categoria, descricao: i.descricao || null, valor: reais(i.valor_reais), data: i.data || todayStr(tz) },
        });
        return { ok: true, despesaId: d.id };
      },
    },
    // ---------- desempenho ----------
    {
      modulo: "desempenho",
      acao: "consultar",
      name: "relatorio_desempenho",
      description: "Relatorio de desempenho do periodo: ocupacao, no-show, clientes, servicos, profissionais e receita.",
      schema: z.object({ de: z.string().optional(), ate: z.string().optional(), profissional_id: z.string().optional() }),
      handler: async ({ de, ate, profissional_id }) => {
        const p = parsePeriod({ de, ate }, tz);
        const r = await metricas.desempenho({ tenantId, from: p.from, to: p.to, profissionalId: profissional_id });
        return {
          ok: true,
          periodo: `${p.from} a ${p.to}`,
          ocupacao: `${r.capacidade.taxaOcupacao}%`,
          capacidadeServicos: r.capacidade.capacidadeServicos,
          metaServicos: r.capacidade.metaServicos,
          servicosRealizados: r.capacidade.servicosRealizados,
          horasPerdidasNoShow: r.capacidade.horasPerdidasNoShow,
          taxaNoShow: `${r.comparecimento.taxaNoShow}%`,
          taxaCancelamento: `${r.comparecimento.taxaCancelamento}%`,
          expiradosSemPagamento: r.comparecimento.expiradosSemPagamento,
          clientes: r.clientes,
          topServicos: r.servicos.maisRealizados.slice(0, 5).map((s) => `${s.nome}: ${s.quantidade}`),
          profissionais: r.profissionais.map((x) => `${x.nome}: ${x.servicos} servicos, ${brl(x.faturamento)}, ocupacao ${x.ocupacao}%`),
          faturamento: brl(r.receita.faturamento),
          ticketMedio: brl(r.receita.ticketMedio),
          origem: r.receita.origem,
        };
      },
    },
    ...assistenteTools(ctx),
  ];
}

function permitido(permissoes, tool) {
  const lista = Array.isArray(permissoes?.[tool.acao]) ? permissoes[tool.acao] : [];
  // quem pode alterar um modulo tambem pode consulta-lo
  if (tool.acao === "consultar" && Array.isArray(permissoes?.alterar) && permissoes.alterar.includes(tool.modulo)) return true;
  return lista.includes(tool.modulo);
}

// O historico guarda so o texto das mensagens, nao o resultado das ferramentas: o modelo costuma
// passar o NOME do profissional/servico em vez do id (ex.: "Barbara domingos"), e a ferramenta
// voltava vazia como se nao houvesse horario. Aceita id ou nome (sem diferenciar maiuscula/acento);
// nome que nao bate com ninguem vira erro explicito com a lista de opcoes.
const semAcento = (v) => String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

function resolvedorDeIds(tenantId) {
  let cache = null;
  const carregar = async () => {
    if (!cache) {
      const [profissionais, servicos] = await Promise.all([
        prisma.profissional.findMany({ where: { tenantId }, select: { id: true, nome: true, ativo: true } }),
        prisma.servico.findMany({ where: { tenantId }, select: { id: true, nome: true, ativo: true } }),
      ]);
      cache = { profissionais, servicos };
    }
    return cache;
  };
  const achar = (lista, v, tipo) => {
    if (lista.some((x) => x.id === v)) return v;
    const alvo = semAcento(v);
    const ativos = lista.filter((x) => x.ativo !== false);
    const achado =
      ativos.find((x) => semAcento(x.nome) === alvo) ||
      ativos.find((x) => semAcento(x.nome).startsWith(alvo)) ||
      ativos.find((x) => alvo && (semAcento(x.nome).includes(alvo) || alvo.includes(semAcento(x.nome))));
    if (achado) return achado.id;
    const erro = new Error(`${tipo} "${v}" nao encontrado. Opcoes: ${ativos.map((x) => `${x.nome} (id ${x.id})`).join(", ")}`);
    throw erro;
  };
  return async (input) => {
    if (!input || typeof input !== "object") return input;
    const { profissionais, servicos } = await carregar();
    const i = { ...input };
    if (i.profissional_id) i.profissional_id = achar(profissionais, i.profissional_id, "Profissional");
    if (Array.isArray(i.profissional_ids)) i.profissional_ids = i.profissional_ids.map((v) => achar(profissionais, v, "Profissional"));
    if (i.servico_id) i.servico_id = achar(servicos, i.servico_id, "Servico");
    if (Array.isArray(i.servico_ids)) i.servico_ids = i.servico_ids.map((v) => achar(servicos, v, "Servico"));
    return i;
  };
}

function buildTools(ctx) {
  const permissoes = ctx.autorizado.permissoes || {};
  // referencias basicas (ids de profissionais/servicos) sao liberadas para quem tem qualquer permissao de agenda
  const temAgenda = (permissoes.consultar || []).concat(permissoes.alterar || []).includes("agenda");
  const referencias = ["listar_profissionais", "listar_servicos"];
  const resolver = resolvedorDeIds(ctx.tenant.id);
  return allTools(ctx)
    .filter((t) => permitido(permissoes, t) || (temAgenda && referencias.includes(t.name)))
    .map((t) => ({ ...t, handler: async (input) => t.handler(await resolver(input)) }));
}

module.exports = { MODULOS, buildSystemPrompt, buildTools };
