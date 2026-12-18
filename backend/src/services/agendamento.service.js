// Ciclo de vida do agendamento (escopo 4.2 a 4.9, 6.3 a 6.7).
const prisma = require("../lib/prisma");
const env = require("../config/env");
const events = require("../lib/events");
const disponibilidade = require("./disponibilidade.service");
const pagamentos = require("./pagamentos/pagamento.service");
const politica = require("./politica.service");
const fidelidade = require("./fidelidade.service");
const { encontrarOuCriarCliente } = require("./cliente.service");
const pacotes = require("./pacote.service");
const { dispararAutomacao } = require("./automacao.service");
const { enviarTexto } = require("./whatsapp/whatsapp.service");
const { badRequest, notFound, conflict, createAppError } = require("../lib/errors");
const { addMinutes, zonedParts, zonedToUtc, addDays, isDateStr, formatDateBr, formatTimeBr } = require("../lib/time");
const { brl, log, textOrNull, toInt, normalizePhone, requirePhone } = require("../lib/helpers");

const INCLUDE_COMPLETO = {
  cliente: true,
  profissional: { select: { id: true, nome: true, cor: true } },
  servicos: { orderBy: { ordem: "asc" } },
  produtos: true,
  pagamentos: { orderBy: { createdAt: "asc" } },
  reembolsos: true,
};

// ---------- serializacao ----------

function situacaoPagamento(ag) {
  const aprovados = (ag.pagamentos || []).filter((p) => ["APROVADO", "REEMBOLSADO_PARCIAL", "REEMBOLSADO"].includes(p.status));
  if (ag.status === "AGUARDANDO_PAGAMENTO") return "AGUARDANDO";
  if (ag.status === "CONCLUIDO" && valorEmAberto(ag) > 0) return "COMANDA_ABERTA";
  // so o sinal foi pago online: o resto e recebido ao finalizar
  if (["CONFIRMADO", "EM_ATENDIMENTO"].includes(ag.status) && aprovados.length && valorEmAberto(ag) > 0) return "SINAL_PAGO";
  if (aprovados.some((p) => p.modo === "ONLINE")) return "PAGO_ONLINE";
  if (aprovados.some((p) => p.modo === "LOCAL")) return "PAGO_LOCAL";
  if (ag.modoPagamento === "LOCAL") return "PAGAR_NO_LOCAL";
  if (ag.valorTotal === 0) return "SEM_COBRANCA";
  return "AGUARDANDO";
}

function serializar(ag, tenant) {
  const tolerancia = tenant?.toleranciaPendenteMin ?? 10;
  const agora = Date.now();
  const pendenteFinalizacao =
    ["CONFIRMADO", "EM_ATENDIMENTO"].includes(ag.status) && agora > addMinutes(ag.fim, tolerancia).getTime();
  const tz = tenant?.timezone || "America/Sao_Paulo";
  const p = zonedParts(ag.inicio, tz);
  return {
    ...ag,
    data: p.date,
    hora: p.time,
    horaFim: zonedParts(ag.fim, tz).time,
    horaFimIntervalo: zonedParts(ag.fimIntervalo, tz).time,
    pendenteFinalizacao,
    situacaoPagamento: situacaoPagamento(ag),
    segundosRestantesReserva:
      ag.status === "AGUARDANDO_PAGAMENTO" && ag.expiraEm ? Math.max(0, Math.floor((new Date(ag.expiraEm) - agora) / 1000)) : null,
    linkPagamento: (ag.pagamentos || []).find((x) => x.status === "PENDENTE")?.linkPagamento || null,
  };
}

// Aviso do assistente pessoal (alertas.service). require tardio: alertas usa whatsapp.service,
// e aviso nunca pode derrubar o fluxo do agendamento.
const ORIGEM_ROTULO = { SITE: "pelo site", AGENTE: "pela IA no WhatsApp", PORTAL: "pela área da cliente", MANUAL: "pela equipe" };
function avisar(tenantId, id, tipo) {
  setImmediate(async () => {
    try {
      const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
      const ag = serializar(await obter(tenantId, id), tenant);
      const servicos = (ag.servicos || []).map((s) => s.nome).join(" + ");
      const quando = `${ag.data.slice(8, 10)}/${ag.data.slice(5, 7)} às ${ag.hora}`;
      const quem = ag.cliente?.nome || "Cliente";
      const alertas = require("./alertas.service");
      if (tipo === "NOVO_AGENDAMENTO") {
        await alertas.registrarAlerta(tenantId, {
          tipo,
          titulo: "Novo agendamento",
          texto: `${quem} · ${servicos} · ${quando}${ag.profissional?.nome ? ` com ${ag.profissional.nome}` : ""} (${ORIGEM_ROTULO[ag.origem] || "agendado"}).`,
        });
      } else {
        await alertas.registrarAlerta(tenantId, {
          tipo,
          titulo: "Cancelamento",
          texto: `${quem} cancelou ${servicos} de ${quando}.${ag.motivoCancelamento ? ` Motivo: ${ag.motivoCancelamento}` : ""} O horário ficou livre.`,
        });
      }
    } catch (error) {
      log("agenda", "aviso_falhou", { tenantId, id, tipo, erro: error.message });
    }
  });
}

async function obter(tenantId, id) {
  const ag = await prisma.agendamento.findFirst({ where: { id, tenantId }, include: INCLUDE_COMPLETO });
  if (!ag) throw notFound("Agendamento nao encontrado.");
  return ag;
}

async function obterSerializado(tenantId, id) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  return serializar(await obter(tenantId, id), tenant);
}

function notificarAgenda(tenantId, agendamentoId, acao) {
  events.publish(tenantId, "agenda.atualizada", { agendamentoId, acao });
}

// ---------- criacao ----------

function parseInicio({ inicio, data, hora }, tz) {
  if (inicio) {
    const d = new Date(inicio);
    if (Number.isNaN(d.getTime())) throw badRequest("Data/hora de inicio invalida.");
    return d;
  }
  if (isDateStr(data) && /^\d{2}:\d{2}$/.test(String(hora || ""))) return zonedToUtc(data, hora, tz);
  throw badRequest("Informe data e horario do agendamento.");
}

// Site e agente: "LOCAL" so quando o estabelecimento libera pagar no local e o mes do
// atendimento nao esta entre os de pagamento antecipado (ex.: dezembro). O resto paga online.
function aceitaPagarNoLocal(tenant, inicio) {
  if (!tenant.pagarNoLocalAtivo) return false;
  const { month } = zonedParts(inicio, tenant.timezone);
  return !(tenant.mesesPagamentoAntecipado || []).includes(month);
}

// Cliente que ja faltou: a partir de 2 no-shows o site e a IA so marcam com sinal pago antes
// (pedido da Dra, 10/11/2026). Na ficha da cliente da para forcar sempre ou nunca.
const FALTAS_PARA_SINAL = 2;
async function clienteExigeSinal(tenantId, cliente) {
  if (!cliente) return false;
  if (cliente.exigeSinal === true) return true;
  if (cliente.exigeSinal === false) return false;
  const faltas = await prisma.agendamento.count({ where: { tenantId, clienteId: cliente.id, status: "NO_SHOW" } });
  return faltas >= FALTAS_PARA_SINAL;
}

// Site e agente com pagamento obrigatorio (mes antecipado, estabelecimento sem pagar no local ou cliente
// que exige sinal): cobra so o sinal (tenant.sinalPct). Painel (MANUAL) cobra o valor inteiro, como antes.
function valorDaReserva(tenant, inicio, valorTotal, origem, { exigeSinal = false } = {}) {
  const pct = Math.min(100, Math.max(1, Number(tenant.sinalPct) || 100));
  if (origem === "MANUAL" || pct >= 100 || (aceitaPagarNoLocal(tenant, inicio) && !exigeSinal)) return valorTotal;
  return Math.max(1, Math.round((valorTotal * pct) / 100));
}

function formaPagamentoCliente(tenant, inicio, pedida) {
  if (pedida !== "LOCAL") return "ONLINE";
  if (!aceitaPagarNoLocal(tenant, inicio)) throw badRequest("Para este mês o pagamento é antecipado: o horário só é confirmado com o pagamento online.");
  return "LOCAL";
}

async function lockProfissional(tx, profissionalId) {
  await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", `agenda:${profissionalId}`);
}

async function sobreposicoes(tx, { tenantId, profissionalId, inicio, fimIntervalo, excluirId }) {
  return tx.agendamento.findMany({
    where: {
      tenantId,
      profissionalId,
      id: excluirId ? { not: excluirId } : undefined,
      status: { in: disponibilidade.STATUS_OCUPAM },
      inicio: { lt: fimIntervalo },
      fimIntervalo: { gt: inicio },
      OR: [{ status: { not: "AGUARDANDO_PAGAMENTO" } }, { expiraEm: { gt: new Date() } }, { expiraEm: null }],
    },
    select: { id: true },
  });
}

const temTelefone = (c) => Boolean(c?.telefone) && !String(c.telefone).startsWith("mesclado-");

/** Cliente sem telefone: grava o numero informado ou recusa o agendamento. */
async function garantirTelefone(tx, tenantId, cliente, telefoneInformado) {
  if (temTelefone(cliente)) return cliente;
  if (!normalizePhone(telefoneInformado || "")) {
    throw badRequest(`${cliente.nome || "Esta cliente"} não tem WhatsApp cadastrado. Informe o telefone para agendar.`, { exigeTelefone: true, clienteId: cliente.id });
  }
  const telefone = requirePhone(telefoneInformado);
  const outro = await tx.cliente.findUnique({ where: { tenantId_telefone: { tenantId, telefone } } });
  if (outro && outro.id !== cliente.id) {
    throw conflict(`Este telefone já é do cadastro de ${outro.nome}. Junte os dois cadastros ou use o de ${outro.nome}.`, {
      telefoneDeOutro: { id: outro.id, nome: outro.nome, telefone: outro.telefone },
    });
  }
  return tx.cliente.update({ where: { id: cliente.id }, data: { telefone } });
}

/**
 * Cria agendamento.
 * pagamento: "LINK" (envia link pelo WhatsApp), "PIX" (QR na tela), "LOCAL" (dinheiro/maquininha no local),
 *            "ONLINE" (site/agente: checkout SMG).
 */
async function criar(input) {
  const {
    tenantId,
    origem = "MANUAL",
    servicoIds,
    profissionalId,
    produtos = [],
    observacoes,
    encaixe = false,
    cupomCodigo,
    recompensaId,
    ignorarAgendamentoId = null,
    usarPacote = false,
  } = input;
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw notFound("Estabelecimento nao encontrado.");
  const inicioPedido = parseInicio(input, tenant.timezone);
  // cliente que ja faltou (2 no-shows ou marcada na ficha): pelo site/IA so com sinal
  let exigeSinal = false;
  if (origem !== "MANUAL") {
    const telefonePrevio = normalizePhone(input.cliente?.telefone || "");
    const clientePrevio = input.clienteId
      ? await prisma.cliente.findFirst({ where: { id: input.clienteId, tenantId } })
      : telefonePrevio
        ? await prisma.cliente.findUnique({ where: { tenantId_telefone: { tenantId, telefone: telefonePrevio } } })
        : null;
    exigeSinal = await clienteExigeSinal(tenantId, clientePrevio);
  }
  if (exigeSinal && input.pagamento === "LOCAL") throw badRequest("Para esta cliente o horário só é confirmado com o sinal pago antes.");
  const formaPagamento = origem === "MANUAL" ? input.pagamento || "LOCAL" : exigeSinal ? "ONLINE" : formaPagamentoCliente(tenant, inicioPedido, input.pagamento);
  if (!["LINK", "PIX", "LOCAL", "ONLINE"].includes(formaPagamento)) throw badRequest("Forma de pagamento invalida.");
  if (origem !== "MANUAL" && encaixe) throw badRequest("Encaixe so pode ser feito pelo estabelecimento.");

  const servicos = await disponibilidade.resolverServicos(tenantId, servicoIds);
  if (!profissionalId) throw badRequest("Escolha o profissional.");
  const habilitados = disponibilidade.profissionaisHabilitados(servicos);
  if (!habilitados.includes(profissionalId)) throw badRequest("Este profissional nao realiza todos os servicos escolhidos.");

  const inicio = inicioPedido;
  const horarios = disponibilidade.calcularHorarios(inicio, servicos);

  if (origem !== "MANUAL") {
    if (inicio.getTime() < Date.now()) throw badRequest("Horário no passado.");
    const valido = await disponibilidade.validarHorarioOferecido({ tenantId, servicos, profissionalId, inicio, excluirAgendamentoId: ignorarAgendamentoId || undefined });
    if (!valido) throw conflict("Este horário não está mais disponível. Escolha outro horário.");
  } else {
    const conflitos = await disponibilidade.verificarConflitos({ tenantId, profissionalId, inicio, fimIntervalo: horarios.fimIntervalo });
    if (conflitos.length && !encaixe) {
      throw conflict("O horario escolhido tem conflitos. Confirme o encaixe para continuar.", { conflitos, requerEncaixe: true });
    }
  }

  // produtos (order bump)
  const produtosValidos = [];
  if (produtos.length) {
    if (!tenant.venderProdutos) throw badRequest("A venda de produtos esta desativada.");
    for (const item of produtos) {
      const quantidade = toInt(item.quantidade, 1, { min: 1, max: 99 });
      const produto = await prisma.produto.findFirst({ where: { id: item.produtoId, tenantId, ativo: true } });
      if (!produto) throw badRequest("Produto invalido.");
      if (produto.estoque < quantidade) throw badRequest(`Estoque insuficiente para ${produto.nome}.`);
      produtosValidos.push({ produto, quantidade });
    }
  }

  const resultado = await prisma.$transaction(
    async (tx) => {
      await lockProfissional(tx, profissionalId);
      if (!encaixe) {
        const choques = await sobreposicoes(tx, { tenantId, profissionalId, inicio: horarios.inicio, fimIntervalo: horarios.fimIntervalo, excluirId: ignorarAgendamentoId });
        if (choques.length) throw conflict("Este horário acabou de ser ocupado. Escolha outro horário.");
      }

      let cliente = input.clienteId
        ? await tx.cliente.findFirst({ where: { id: input.clienteId, tenantId } })
        : await encontrarOuCriarCliente(tenantId, input.cliente || {}, tx);
      if (!cliente) throw badRequest("Cliente nao encontrado.");
      // Sem WhatsApp a cliente nao recebe lembrete e a IA nao acha o horario dela (Madalena e
      // Marlene, 13/11/2026: horarios no cadastro importado sem telefone). Novo agendamento so
      // com telefone; o painel manda o numero junto e ele fica salvo na ficha.
      if (!ignorarAgendamentoId) cliente = await garantirTelefone(tx, tenantId, cliente, input.telefoneCliente);

      let itensServico = servicos.map((s, ordem) => ({
        servicoId: s.id,
        nome: s.nome,
        preco: s.preco,
        duracaoMin: s.duracaoMin,
        intervaloMin: s.intervaloMin,
        ordem,
      }));
      // Pacote do cliente (so pelo painel): cada servico coberto usa uma sessao e entra com preco 0.
      if (usarPacote && origem === "MANUAL") {
        const r = await pacotes.consumirNoAgendamento(tx, { tenantId, clienteId: cliente.id, itensServico, inicio: horarios.inicio });
        if (!r.cobertos) throw badRequest("O cliente nao tem sessao de pacote disponivel para estes servicos.");
        itensServico = r.itens;
      }
      const valorServicos = itensServico.reduce((acc, s) => acc + s.preco, 0);
      const valorProdutos = produtosValidos.reduce((acc, p) => acc + p.produto.preco * p.quantidade, 0);

      let desconto = 0;
      let cupomId = null;
      if (recompensaId) {
        if (!tenant.fidelidadeAtiva) throw badRequest("Programa de fidelidade desativado.");
        const r = await fidelidade.aplicarRecompensa(tx, { tenantId, recompensaId, clienteId: cliente.id, itensServico });
        desconto += r.desconto;
      }
      if (cupomCodigo) {
        const r = await fidelidade.aplicarCupom(tx, { tenantId, codigo: cupomCodigo, clienteId: cliente.id, subtotal: valorServicos + valorProdutos - desconto });
        desconto += r.desconto;
        cupomId = r.cupom.id;
      }
      const valorTotal = Math.max(0, valorServicos + valorProdutos - desconto);
      const precisaPagamentoOnline = formaPagamento !== "LOCAL" && valorTotal > 0;
      const valorReserva = precisaPagamentoOnline ? valorDaReserva(tenant, horarios.inicio, valorTotal, origem, { exigeSinal }) : 0;

      const agendamento = await tx.agendamento.create({
        data: {
          tenantId,
          clienteId: cliente.id,
          profissionalId,
          inicio: horarios.inicio,
          fim: horarios.fim,
          fimIntervalo: horarios.fimIntervalo,
          status: precisaPagamentoOnline ? "AGUARDANDO_PAGAMENTO" : "CONFIRMADO",
          origem,
          modoPagamento: formaPagamento === "LOCAL" ? "LOCAL" : "ONLINE",
          valorServicos,
          valorProdutos,
          desconto,
          valorTotal,
          cupomId,
          recompensaId: recompensaId || null,
          expiraEm: precisaPagamentoOnline ? addMinutes(new Date(), env.reservaMinutos) : null,
          encaixe: Boolean(encaixe),
          observacoes: textOrNull(observacoes),
          servicos: { create: itensServico },
          produtos: {
            create: produtosValidos.map((p) => ({ produtoId: p.produto.id, nome: p.produto.nome, quantidade: p.quantidade, precoUnit: p.produto.preco })),
          },
        },
      });

      let pagamento = null;
      if (precisaPagamentoOnline) {
        pagamento = await pagamentos.criarPagamentoOnline(tx, {
          tenantId,
          clienteId: cliente.id,
          agendamentoId: agendamento.id,
          valor: valorReserva,
          origem: origem === "MANUAL" ? "MANUAL" : origem,
          descricao: `${valorReserva < valorTotal ? "Sinal: " : ""}${itensServico.map((s) => s.nome).join(" + ")}`,
        });
      }
      return { agendamento, pagamento, cliente };
    },
    { timeout: 20000 }
  );

  log("agenda", "criado", { tenantId, agendamentoId: resultado.agendamento.id, origem, formaPagamento, encaixe });

  if (resultado.agendamento.status === "CONFIRMADO" && origem !== "MANUAL") {
    await baixarEstoqueAgendamento(resultado.agendamento.id);
    // Pela IA a confirmacao ja vai na resposta dela ("Seu agendamento foi concluido com sucesso"):
    // a automacao mandava uma segunda mensagem de confirmacao logo em seguida.
    if (origem !== "AGENTE") await dispararAutomacao("CONFIRMACAO", resultado.agendamento.id);
    avisar(tenantId, resultado.agendamento.id, "NOVO_AGENDAMENTO");
  }
  if (formaPagamento === "PIX" && resultado.pagamento) {
    await pagamentos.gerarPix(resultado.pagamento.id);
  }
  if (formaPagamento === "LINK" && resultado.pagamento) {
    const ag = await obter(tenantId, resultado.agendamento.id);
    await enviarTexto(
      tenantId,
      resultado.cliente.telefone,
      `Oi, ${resultado.cliente.nome.split(" ")[0]}! Seu horário de ${ag.servicos.map((s) => s.nome).join(" + ")} em ${formatDateBr(ag.inicio, tenant.timezone)} às ${formatTimeBr(
        ag.inicio,
        tenant.timezone
      )} está reservado por ${env.reservaMinutos} minutos. Valor: ${brl(ag.valorTotal)}. Pague aqui para confirmar: ${resultado.pagamento.linkPagamento}`,
      { autor: "SISTEMA", clienteId: resultado.cliente.id }
    );
  }
  if (resultado.agendamento.status === "CONFIRMADO" && origem === "MANUAL") {
    await baixarEstoqueAgendamento(resultado.agendamento.id);
    // Marcado pela equipe tambem recebe a confirmacao (pedido da Dra, 13/11/2026: horario, tolerancia
    // e prazo para desmarcar). Nao vai para quem esta sendo atendida agora nem na remarcacao.
    if (!ignorarAgendamentoId && new Date(resultado.agendamento.inicio) > addMinutes(new Date(), 15)) {
      await dispararAutomacao("CONFIRMACAO", resultado.agendamento.id);
    }
  }

  notificarAgenda(tenantId, resultado.agendamento.id, "criado");
  return obterSerializado(tenantId, resultado.agendamento.id);
}

// Ficha de consumo dos servicos realizados -> saida no estoque de materiais (uma vez por atendimento).
async function baixarMateriaisAgendamento(tenantId, agendamentoId) {
  const marcado = await prisma.agendamento.updateMany({ where: { id: agendamentoId, tenantId, materiaisBaixadosEm: null }, data: { materiaisBaixadosEm: new Date() } });
  if (!marcado.count) return [];
  const ag = await prisma.agendamento.findUnique({
    where: { id: agendamentoId },
    include: { cliente: { select: { nome: true } }, servicos: { select: { servicoId: true, nome: true } } },
  });
  const servicoIds = ag.servicos.map((s) => s.servicoId).filter(Boolean);
  if (!servicoIds.length) return [];
  const fichas = await prisma.servicoMaterial.findMany({ where: { servicoId: { in: servicoIds } } });
  const total = new Map();
  for (const s of ag.servicos) for (const f of fichas.filter((x) => x.servicoId === s.servicoId)) total.set(f.materialId, (total.get(f.materialId) || 0) + f.quantidade);
  const dia = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", timeZone: "America/Sao_Paulo" }).format(ag.inicio);
  const baixados = [];
  for (const [materialId, uso] of total) {
    await prisma.$transaction(async (tx) => {
      const m = await tx.material.findUnique({ where: { id: materialId } });
      if (!m || m.tenantId !== tenantId) return;
      const saldo = Math.max(0, Math.round((m.quantidade - uso) * 1000) / 1000);
      const faltou = m.quantidade < uso;
      await tx.materialMovimento.create({
        data: {
          tenantId, materialId, tipo: "SAIDA", quantidade: uso, saldo,
          observacao: `Atendimento de ${ag.cliente?.nome || "cliente"} em ${dia} (${ag.servicos.map((s) => s.nome).join(" + ")})${faltou ? `: o estoque tinha so ${m.quantidade}, confira a contagem` : ""}`,
          usuarioNome: "Baixa automatica",
        },
      });
      await tx.material.update({ where: { id: materialId }, data: { quantidade: saldo } });
      baixados.push({ material: m.nome, quantidade: uso, saldo });
    });
  }
  return baixados;
}

async function baixarEstoqueAgendamento(agendamentoId) {
  const itens = await prisma.agendamentoProduto.findMany({ where: { agendamentoId, estoqueBaixado: false } });
  for (const item of itens) {
    await prisma.produto.update({ where: { id: item.produtoId }, data: { estoque: { decrement: item.quantidade } } });
    await prisma.agendamentoProduto.update({ where: { id: item.id }, data: { estoqueBaixado: true } });
  }
}

// ---------- pagamento confirmado / expiracao ----------

async function confirmarPorPagamento(agendamentoId) {
  const ag = await prisma.agendamento.findUnique({ where: { id: agendamentoId }, include: { pagamentos: true } });
  if (!ag) return;

  if (ag.status === "AGUARDANDO_PAGAMENTO") {
    await prisma.agendamento.update({ where: { id: ag.id }, data: { status: "CONFIRMADO", expiraEm: null } });
    await baixarEstoqueAgendamento(ag.id);
    await dispararAutomacao("CONFIRMACAO", ag.id);
    notificarAgenda(ag.tenantId, ag.id, "confirmado");
    if (ag.origem !== "MANUAL") avisar(ag.tenantId, ag.id, "NOVO_AGENDAMENTO");
    return;
  }

  // Pagamento que chegou para um agendamento ja cancelado pelo estabelecimento ou pelo cliente
  // (o Pix continuava valido no Mercado Pago): nao ha horario para confirmar, devolve tudo.
  if (["CANCELADO", "NO_SHOW"].includes(ag.status) && !ag.expirado) {
    const tenant = await prisma.tenant.findUnique({ where: { id: ag.tenantId } });
    const pagos = await prisma.pagamento.findMany({ where: { agendamentoId: ag.id, status: "APROVADO", pagoEm: { gte: ag.canceladoEm || new Date(0) } } });
    for (const p of pagos) {
      await pagamentos.reembolsar({ pagamento: p, tenant, valor: p.valorBruto, regra: "ESTABELECIMENTO", percentual: 100, agendamentoId: ag.id });
    }
    log("agenda", "pagamento_apos_cancelamento_reembolsado", { agendamentoId: ag.id, pagamentos: pagos.length });
    return;
  }

  // Pagamento que chegou depois da expiracao: reativa se o horario continuar livre; senao, devolve integralmente.
  if (ag.status === "CANCELADO" && ag.expirado) {
    const conflitos = await disponibilidade.verificarConflitos({
      tenantId: ag.tenantId,
      profissionalId: ag.profissionalId,
      inicio: ag.inicio,
      fimIntervalo: ag.fimIntervalo,
      excluirAgendamentoId: ag.id,
    });
    if (!conflitos.length && new Date(ag.inicio) > new Date()) {
      await prisma.agendamento.update({ where: { id: ag.id }, data: { status: "CONFIRMADO", expirado: false, canceladoEm: null, motivoCancelamento: null } });
      await pacotes.reconsumirDoAgendamento(ag.id);
      await baixarEstoqueAgendamento(ag.id);
      await dispararAutomacao("CONFIRMACAO", ag.id);
      notificarAgenda(ag.tenantId, ag.id, "confirmado");
    } else {
      const tenant = await prisma.tenant.findUnique({ where: { id: ag.tenantId } });
      const pagos = await prisma.pagamento.findMany({ where: { agendamentoId: ag.id, status: "APROVADO" } });
      for (const p of pagos) {
        await pagamentos.reembolsar({ pagamento: p, tenant, valor: p.valorBruto, regra: "ESTABELECIMENTO", percentual: 100, agendamentoId: ag.id });
      }
      log("agenda", "pagamento_apos_expiracao_reembolsado", { agendamentoId: ag.id });
    }
  }
}

// Ultima conferencia no Mercado Pago antes de liberar a reserva: se o cliente pagou e o
// webhook nao chegou, a aprovacao confirma aqui e a expiracao abaixo nao pega o registro.
async function conferirPagamentosAntesDeExpirar(filtro) {
  const pendentes = await prisma.pagamento.findMany({ where: { ...filtro, status: "PENDENTE", gateway: "mercadopago" }, select: { id: true } });
  for (const { id } of pendentes) {
    await pagamentos
      .sincronizarPagamento(id, { forcar: true })
      .catch((e) => log("pagamentos", "conferencia_antes_de_expirar_falhou", { pagamentoId: id, erro: e.message }));
  }
}

async function expirarReservas() {
  const vencidos = await prisma.agendamento.findMany({
    where: { status: "AGUARDANDO_PAGAMENTO", expiraEm: { lt: new Date() } },
    select: { id: true, tenantId: true, recompensaId: true, clienteId: true },
  });
  for (const ag of vencidos) {
    await conferirPagamentosAntesDeExpirar({ agendamentoId: ag.id });
    const r = await prisma.agendamento.updateMany({
      where: { id: ag.id, status: "AGUARDANDO_PAGAMENTO" },
      data: { status: "CANCELADO", expirado: true, canceladoEm: new Date(), motivoCancelamento: "Pagamento nao realizado no prazo da reserva." },
    });
    if (!r.count) continue;
    await prisma.pagamento.updateMany({ where: { agendamentoId: ag.id, status: "PENDENTE" }, data: { status: "EXPIRADO" } });
    await pacotes.devolverDoAgendamento(ag.id);
    await fidelidade.estornarRecompensa({ ...ag });
    log("agenda", "reserva_expirada", { agendamentoId: ag.id });
    notificarAgenda(ag.tenantId, ag.id, "expirado");
  }
  return vencidos.length;
}

// ---------- operacao: iniciar / finalizar ----------

async function iniciar(tenantId, id) {
  const ag = await obter(tenantId, id);
  if (ag.status !== "CONFIRMADO") throw badRequest("So e possivel iniciar um agendamento confirmado.");
  await prisma.agendamento.update({ where: { id }, data: { status: "EM_ATENDIMENTO", iniciadoEm: new Date() } });
  notificarAgenda(tenantId, id, "iniciado");
  return obterSerializado(tenantId, id);
}

async function adicionarProduto(tenantId, id, { produtoId, quantidade }) {
  const ag = await obter(tenantId, id);
  if (!["EM_ATENDIMENTO", "CONFIRMADO"].includes(ag.status)) throw badRequest("Produtos so podem ser adicionados durante o atendimento.");
  const qtd = toInt(quantidade, 1, { min: 1, max: 99 });
  const produto = await prisma.produto.findFirst({ where: { id: produtoId, tenantId, ativo: true } });
  if (!produto) throw badRequest("Produto invalido.");
  if (produto.estoque < qtd) throw badRequest(`Estoque insuficiente para ${produto.nome}.`);
  await prisma.agendamentoProduto.create({
    data: { agendamentoId: id, produtoId, nome: produto.nome, quantidade: qtd, precoUnit: produto.preco, adicionadoNoAtendimento: true },
  });
  await prisma.agendamento.update({
    where: { id },
    data: { valorProdutos: { increment: produto.preco * qtd }, valorTotal: { increment: produto.preco * qtd } },
  });
  notificarAgenda(tenantId, id, "produto");
  return obterSerializado(tenantId, id);
}

// Valor ainda nao pago do agendamento (ex.: pagamento no local ou produtos adicionados no atendimento).
function valorEmAberto(ag) {
  const pago = (ag.pagamentos || [])
    .filter((p) => ["APROVADO", "REEMBOLSADO_PARCIAL", "REEMBOLSADO"].includes(p.status))
    .reduce((acc, p) => acc + p.valorBruto, 0);
  return Math.max(0, ag.valorTotal - pago);
}

function sugerirRetorno(ag, tenant) {
  const dias = Math.max(0, ...ag.servicos.map((s) => s.retornoDias || 0));
  if (!dias) return null;
  return addDays(zonedParts(new Date(), tenant.timezone).date, dias);
}

async function previaFinalizacao(tenantId, id) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  const servicosCad = await prisma.servico.findMany({ where: { id: { in: ag.servicos.map((s) => s.servicoId) } }, select: { id: true, retornoDias: true } });
  const comRetorno = ag.servicos.map((s) => ({ ...s, retornoDias: servicosCad.find((c) => c.id === s.servicoId)?.retornoDias || 0 }));
  return {
    agendamento: serializar(ag, tenant),
    valorEmAberto: valorEmAberto(ag),
    retornoSugerido: sugerirRetorno({ ...ag, servicos: comRetorno }, tenant),
    comanda: await comandaAberta(tenantId, ag.clienteId, id),
  };
}

// ---------- comanda aberta ----------
// Atendimento finalizado com "Pagar depois" (ex.: a cliente faz dois procedimentos seguidos e paga
// tudo no fim). O valor fica em aberto ate ser recebido, junto com o proximo ou pelo painel.

async function comandaAberta(tenantId, clienteId, excluirId = null) {
  const concluidos = await prisma.agendamento.findMany({
    where: { tenantId, clienteId, status: "CONCLUIDO", id: excluirId ? { not: excluirId } : undefined, finalizadoEm: { gte: new Date(Date.now() - 60 * 86400000) } },
    include: { pagamentos: true, servicos: { orderBy: { ordem: "asc" } } },
    orderBy: { inicio: "asc" },
  });
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  return concluidos
    .filter((a) => valorEmAberto(a) > 0)
    .map((a) => ({ id: a.id, data: zonedParts(a.inicio, tenant.timezone).date, hora: zonedParts(a.inicio, tenant.timezone).time, servicos: a.servicos.map((s) => s.nome).join(" + "), valorEmAberto: valorEmAberto(a) }));
}

// Recebe o que esta em aberto de um atendimento (dinheiro/maquininha registra na hora; Pix gera QR).
async function receberEmAberto(tenant, ag, forma) {
  const emAberto = valorEmAberto(ag);
  if (emAberto <= 0) return;
  if (forma === "PIX") {
    const pg = await pagamentos.criarPagamentoOnline(null, { tenantId: tenant.id, clienteId: ag.clienteId, agendamentoId: ag.id, valor: emAberto, origem: "MANUAL", descricao: "Pix no local" });
    await prisma.pagamento.update({ where: { id: pg.id }, data: { modo: "LOCAL" } });
    await pagamentos.gerarPix(pg.id);
  } else {
    await pagamentos.registrarPagamentoLocal(null, { tenantId: tenant.id, clienteId: ag.clienteId, agendamentoId: ag.id, valor: emAberto, forma, origem: "MANUAL" });
  }
}

// Pontos de fidelidade de atendimento ja concluido que acabou de ser pago (comanda).
async function creditarDepoisDePago(tenant, agendamentoId) {
  const final = await prisma.agendamento.findUnique({ where: { id: agendamentoId }, include: { pagamentos: true } });
  const pago = final.pagamentos.filter((p) => p.status === "APROVADO").reduce((acc, p) => acc + p.valorBruto, 0);
  if (pago > 0 && valorEmAberto(final) === 0) await fidelidade.creditarAtendimento(final, tenant, pago);
}

/** Recebe a comanda de outros atendimentos ja finalizados da mesma cliente (so dinheiro/maquininha). */
async function receberComanda(tenant, clienteId, forma, excluirId) {
  if (!["DINHEIRO", "MAQUININHA"].includes(forma)) throw badRequest("A comanda junta só pode ser recebida em dinheiro ou maquininha. No Pix, receba cada atendimento separado.");
  const itens = await comandaAberta(tenant.id, clienteId, excluirId);
  for (const item of itens) {
    const ag = await obter(tenant.id, item.id);
    await receberEmAberto(tenant, ag, forma);
    await creditarDepoisDePago(tenant, item.id);
    notificarAgenda(tenant.id, item.id, "pago");
  }
  return itens.length;
}

/** Painel: recebe o valor em aberto de um atendimento finalizado com "Pagar depois". */
async function receberPagamento(tenantId, id, { formaPagamento, incluirComanda = false } = {}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  if (ag.status !== "CONCLUIDO") throw badRequest("Use Finalizar para receber um atendimento em aberto.");
  if (valorEmAberto(ag) <= 0) throw badRequest("Este atendimento já está pago.");
  if (!["DINHEIRO", "MAQUININHA", "PIX"].includes(formaPagamento)) throw badRequest("Informe a forma de pagamento.");
  if (incluirComanda) await receberComanda(tenant, ag.clienteId, formaPagamento, id);
  await receberEmAberto(tenant, ag, formaPagamento);
  if (formaPagamento !== "PIX") await creditarDepoisDePago(tenant, id);
  log("agenda", "comanda_recebida", { tenantId, id, formaPagamento, incluirComanda });
  notificarAgenda(tenantId, id, "pago");
  return obterSerializado(tenantId, id);
}

/**
 * Finaliza o atendimento (escopo 6.5).
 * body: { servicosRealizados?: [itemId], produtosAdicionais?: [{produtoId, quantidade}],
 *         formaPagamento?: "DINHEIRO"|"MAQUININHA"|"PIX", retorno?: { acao: "ACEITAR"|"ALTERAR"|"SEM", data } }
 */
async function finalizar(tenantId, id, body = {}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  let ag = await obter(tenantId, id);
  if (!["CONFIRMADO", "EM_ATENDIMENTO"].includes(ag.status)) throw badRequest("Este agendamento nao pode ser finalizado.");

  // servicos efetivamente realizados
  if (Array.isArray(body.servicosRealizados) && body.servicosRealizados.length) {
    const removidos = ag.servicos.filter((s) => !body.servicosRealizados.includes(s.id));
    if (removidos.length === ag.servicos.length) throw badRequest("Confirme pelo menos um servico realizado.");
    if (removidos.length) {
      const reducao = removidos.reduce((acc, s) => acc + s.preco, 0);
      await pacotes.devolverDoAgendamento(id, { itemIds: removidos.map((s) => s.id) });
      await prisma.agendamentoServico.deleteMany({ where: { id: { in: removidos.map((s) => s.id) } } });
      await prisma.agendamento.update({
        where: { id },
        data: { valorServicos: { decrement: reducao }, valorTotal: Math.max(0, ag.valorTotal - reducao) },
      });
    }
  }
  for (const p of body.produtosAdicionais || []) {
    await adicionarProduto(tenantId, id, p);
  }
  ag = await obter(tenantId, id);

  // pagamento do que estiver em aberto; "DEPOIS" deixa a comanda aberta (recebe no proximo
  // atendimento da cliente ou pelo painel)
  const emAberto = valorEmAberto(ag);
  const forma = body.formaPagamento;
  const pagarDepois = forma === "DEPOIS";
  if (emAberto > 0 && !forma) throw badRequest("Informe a forma de pagamento do valor em aberto.", { valorEmAberto: emAberto });
  if (!pagarDepois && forma && body.incluirComanda) await receberComanda(tenant, ag.clienteId, forma, id);
  if (emAberto > 0 && !pagarDepois) await receberEmAberto(tenant, ag, forma);

  // duracao real: so entra na media quando Iniciar e Finalizar foram clicados no momento certo
  const finalizadoEm = new Date();
  const limite = addMinutes(ag.fim, tenant.toleranciaPendenteMin);
  // "No momento certo" vale para as duas pontas: Iniciar clicado muito antes do horario (ex.: no dia
  // anterior, por engano) gravaria uma duracao falsa e puxaria a media do servico para baixo.
  const MARGEM_INICIO_MIN = 30;
  const iniciouNoHorario = Boolean(ag.iniciadoEm) && new Date(ag.iniciadoEm) >= addMinutes(ag.inicio, -MARGEM_INICIO_MIN);
  const duracaoValida = iniciouNoHorario && finalizadoEm <= limite;
  if (duracaoValida) {
    const real = Math.max(1, Math.round((finalizadoEm - new Date(ag.iniciadoEm)) / 60000));
    const previsto = ag.servicos.reduce((acc, s) => acc + s.duracaoMin, 0) || 1;
    for (const s of ag.servicos) {
      await prisma.agendamentoServico.update({ where: { id: s.id }, data: { duracaoRealMin: Math.round((real * s.duracaoMin) / previsto) } });
    }
  }

  // retorno sugerido
  let retornoSugerido = null;
  const retorno = body.retorno || {};
  if (retorno.acao === "ALTERAR" && isDateStr(retorno.data)) retornoSugerido = zonedToUtc(retorno.data, "09:00", tenant.timezone);
  else if (retorno.acao !== "SEM") {
    const previa = await previaFinalizacao(tenantId, id);
    if (previa.retornoSugerido) retornoSugerido = zonedToUtc(previa.retornoSugerido, "09:00", tenant.timezone);
  }

  await prisma.agendamento.update({
    where: { id },
    data: { status: "CONCLUIDO", finalizadoEm, duracaoValida, retornoSugerido },
  });
  await baixarEstoqueAgendamento(id);
  await baixarMateriaisAgendamento(tenantId, id).catch((e) => log("agenda", "baixa_materiais_erro", { tenantId, id, erro: e.message }));

  const final = await obter(tenantId, id);
  const pago = final.pagamentos.filter((p) => p.status === "APROVADO").reduce((acc, p) => acc + p.valorBruto, 0);
  // comanda aberta: os pontos entram quando ela for paga (creditarDepoisDePago)
  if (!pagarDepois || emAberto === 0) await fidelidade.creditarAtendimento(final, tenant, pago);

  notificarAgenda(tenantId, id, "finalizado");
  return serializar(final, tenant);
}

// ---------- cancelamento / no-show ----------

async function simularCancelamento(tenantId, id, { tipo = "CANCELAMENTO", porEstabelecimento = false } = {}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  return politica.calcularReembolso({ agendamento: ag, pagamentos: ag.pagamentos, tenant, tipo, porEstabelecimento });
}

async function cancelar(tenantId, id, { tipo = "CANCELAMENTO", porEstabelecimento = false, motivo, notificar = true } = {}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  if (["CANCELADO", "NO_SHOW", "CONCLUIDO"].includes(ag.status)) throw badRequest("Este agendamento nao pode mais ser cancelado.");
  if (tipo === "NO_SHOW" && ag.status !== "CONFIRMADO") throw badRequest("No-show so pode ser registrado em agendamento confirmado.");

  const calculo = politica.calcularReembolso({ agendamento: ag, pagamentos: ag.pagamentos, tenant, tipo, porEstabelecimento });
  // Escopo 4.4: cancelar depois do horario marcado conta como no-show (regra E status).
  const novoStatus = tipo === "NO_SHOW" || (calculo.regra === "NO_SHOW" && ag.status === "CONFIRMADO") ? "NO_SHOW" : "CANCELADO";

  await prisma.agendamento.update({
    where: { id },
    data: { status: novoStatus, canceladoEm: new Date(), motivoCancelamento: textOrNull(motivo) },
  });
  await pagamentos.cancelarCobrancasPendentes({ tenant, agendamentoId: id });

  // reembolso automatico distribuido entre os pagamentos aprovados
  let restante = calculo.valor;
  const reembolsos = [];
  for (const p of ag.pagamentos.filter((x) => ["APROVADO", "REEMBOLSADO_PARCIAL"].includes(x.status))) {
    if (restante <= 0) break;
    const parte = Math.min(restante, p.valorBruto - p.valorReembolsado);
    const r = await pagamentos.reembolsar({ pagamento: p, tenant, valor: parte, regra: calculo.regra, percentual: calculo.percentual, agendamentoId: id });
    if (r) reembolsos.push(r);
    restante -= parte;
  }

  // devolve produtos ao estoque se ja tinham sido baixados
  for (const item of ag.produtos.filter((x) => x.estoqueBaixado)) {
    await prisma.produto.update({ where: { id: item.produtoId }, data: { estoque: { increment: item.quantidade } } });
  }
  await prisma.agendamentoProduto.updateMany({ where: { agendamentoId: id }, data: { estoqueBaixado: false } });
  if (novoStatus === "CANCELADO") {
    await fidelidade.estornarRecompensa(ag);
    await pacotes.devolverDoAgendamento(id);
  }

  if (notificar && novoStatus === "CANCELADO") {
    const textoReembolso = calculo.valor > 0 ? `Valor a ser devolvido: ${brl(calculo.valor)}.` : "";
    await dispararAutomacao("AVISO_CANCELAMENTO", id, { extras: { reembolso: textoReembolso } });
  }
  log("agenda", novoStatus === "NO_SHOW" ? "no_show" : "cancelado", { tenantId, id, regra: calculo.regra, valor: calculo.valor });
  // cancelamento feito pela cliente (site, portal, IA): a equipe nao sabe e o horario ficou livre
  if (novoStatus === "CANCELADO" && !porEstabelecimento) avisar(tenantId, id, "CANCELAMENTO");
  notificarAgenda(tenantId, id, novoStatus.toLowerCase());
  return { agendamento: await obterSerializado(tenantId, id), reembolso: calculo, reembolsos };
}

// ---------- exclusao ----------

/**
 * Apaga o agendamento (lancado errado, teste). Nao avisa a cliente.
 * Bloqueia atendimento concluido e agendamento com dinheiro recebido: esses tem que continuar
 * no Financeiro e no historico (para isso existe o Cancelar, com reembolso).
 */
async function excluir(tenantId, id) {
  const ag = await obter(tenantId, id);
  if (ag.status === "CONCLUIDO") throw badRequest("Atendimento ja finalizado nao pode ser excluido: ele faz parte do Financeiro e do historico da cliente.");
  if (ag.pagamentos.some((p) => ["APROVADO", "REEMBOLSADO", "REEMBOLSADO_PARCIAL"].includes(p.status))) {
    throw badRequest("Este agendamento tem pagamento recebido. Use Cancelar (com reembolso, se for o caso) para nao sumir do Financeiro.");
  }
  // cancelado/no-show ja passaram por isso no cancelar
  if (["AGUARDANDO_PAGAMENTO", "CONFIRMADO", "EM_ATENDIMENTO"].includes(ag.status)) {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    await pagamentos.cancelarCobrancasPendentes({ tenant, agendamentoId: id });
    await fidelidade.estornarRecompensa(ag);
    await pacotes.devolverDoAgendamento(id);
  }
  for (const item of ag.produtos.filter((x) => x.estoqueBaixado)) {
    await prisma.produto.update({ where: { id: item.produtoId }, data: { estoque: { increment: item.quantidade } } });
  }
  await prisma.$transaction([
    prisma.pagamento.deleteMany({ where: { agendamentoId: id, tenantId } }),
    prisma.automacaoEnvio.deleteMany({ where: { tenantId, OR: [{ referencia: id }, { referencia: { startsWith: `${id}:` } }] } }),
    prisma.agendamento.delete({ where: { id } }),
  ]);
  log("agenda", "excluido", { tenantId, id, status: ag.status, cliente: ag.cliente?.nome });
  notificarAgenda(tenantId, id, "excluido");
  return { excluido: true };
}

/**
 * Reserva aguardando pagamento online que a cliente decide pagar no local (ex.: a IA criou com
 * link antes de perguntar). Cancela a cobranca e confirma, como se tivesse nascido "LOCAL".
 */
async function mudarParaPagarNoLocal(tenantId, id) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  if (ag.status !== "AGUARDANDO_PAGAMENTO") throw badRequest("Este agendamento nao esta aguardando pagamento.");
  if (!aceitaPagarNoLocal(tenant, ag.inicio)) throw badRequest("Para este mês o pagamento é antecipado: o horário só é confirmado com o pagamento online.");
  await pagamentos.cancelarCobrancasPendentes({ tenant, agendamentoId: id });
  await prisma.agendamento.update({ where: { id }, data: { status: "CONFIRMADO", modoPagamento: "LOCAL", expiraEm: null } });
  await baixarEstoqueAgendamento(id);
  // so a IA chama esta funcao, e a confirmacao vai na resposta dela (mensagemFinal)
  if (ag.origem !== "AGENTE") await dispararAutomacao("CONFIRMACAO", id);
  if (ag.origem !== "MANUAL") avisar(tenantId, id, "NOVO_AGENDAMENTO");
  log("agenda", "mudou_para_pagar_no_local", { tenantId, id });
  notificarAgenda(tenantId, id, "confirmado");
  return obterSerializado(tenantId, id);
}

/**
 * Cliente confirmou presenca no lembrete (botao Confirmar ou resposta para a IA). Marca tambem os
 * outros horarios dela no mesmo dia (ex.: pe com uma profissional e sobrancelha com outra).
 */
async function confirmarPresenca(tenantId, id) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  if (!["CONFIRMADO", "AGUARDANDO_PAGAMENTO"].includes(ag.status)) throw badRequest("Este agendamento nao esta mais marcado.");
  const dia = zonedParts(ag.inicio, tenant.timezone).date;
  const r = await prisma.agendamento.updateMany({
    where: {
      tenantId,
      clienteId: ag.clienteId,
      status: { in: ["CONFIRMADO", "AGUARDANDO_PAGAMENTO"] },
      inicio: { gte: zonedToUtc(dia, "00:00", tenant.timezone), lt: zonedToUtc(addDays(dia, 1), "00:00", tenant.timezone) },
      presencaConfirmadaEm: null,
    },
    data: { presencaConfirmadaEm: new Date() },
  });
  log("agenda", "presenca_confirmada", { tenantId, id, agendamentos: r.count });
  notificarAgenda(tenantId, id, "presenca");
  return obterSerializado(tenantId, id);
}

/**
 * Sinal recebido fora do sistema (ex.: 30% por Pix de quem marcou dezembro direto com a Dra, 10/11/2026).
 * Fica como pagamento aprovado do agendamento: ao finalizar so o restante e cobrado.
 */
async function registrarSinal(tenantId, id, { valor, forma } = {}) {
  const ag = await obter(tenantId, id);
  if (!["CONFIRMADO", "EM_ATENDIMENTO"].includes(ag.status)) throw badRequest("Só dá para registrar sinal em agendamento confirmado.");
  if (!["PIX", "DINHEIRO", "MAQUININHA"].includes(forma)) throw badRequest("Informe como o sinal foi pago: Pix, dinheiro ou maquininha.");
  const v = toInt(valor, 0, { min: 0 });
  if (v <= 0) throw badRequest("Informe o valor do sinal.");
  const emAberto = valorEmAberto(ag);
  if (v > emAberto) throw badRequest(`O sinal não pode passar do que falta pagar (${brl(emAberto)}).`);
  await prisma.pagamento.create({
    data: { tenantId, clienteId: ag.clienteId, agendamentoId: id, descricao: "Sinal recebido", origem: "MANUAL", modo: "LOCAL", forma, status: "APROVADO", valorBruto: v, taxaGateway: 0, valorLiquido: v, pagoEm: new Date() },
  });
  log("agenda", "sinal_registrado", { tenantId, id, valor: v, forma });
  notificarAgenda(tenantId, id, "pago");
  return obterSerializado(tenantId, id);
}

// ---------- ajuste pelo painel ----------

/**
 * Ajuste manual do agendamento: horario de termino (ex.: reservou 13h-15h e vai ate 14h) e
 * valor cobrado (fez mais ou menos do que a tabela). O valor fica como ajusteValor para nao
 * mexer nos precos dos servicos; o que falta pagar sai da diferenca para o que ja foi pago.
 */
async function ajustar(tenantId, id, { data: novaData, hora, horaFim, valorTotal, encaixe = false, avisar = true } = {}) {
  const ag = await obter(tenantId, id);
  if (!["AGUARDANDO_PAGAMENTO", "CONFIRMADO", "EM_ATENDIMENTO"].includes(ag.status)) {
    throw badRequest("Só dá para editar agendamento em aberto (não finalizado nem cancelado).");
  }
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const data = {};
  const vazio = (v) => v === undefined || v === null || v === "";

  // Dia e horario (pedido da Dra, 13/11/2026: passar a cliente das 10h para as 9h ou para outro dia
  // direto no editar; antes so mudava o termino). Sem termino informado, mantem a duracao.
  const atual = zonedParts(ag.inicio, tenant.timezone);
  const dia = vazio(novaData) ? atual.date : String(novaData);
  if (!isDateStr(dia)) throw badRequest("Data inválida.");
  if (!vazio(hora) && !/^\d{2}:\d{2}$/.test(String(hora))) throw badRequest("Horário de início inválido.");
  if (!vazio(horaFim) && !/^\d{2}:\d{2}$/.test(String(horaFim))) throw badRequest("Horário de término inválido.");
  const inicio = vazio(hora) && dia === atual.date ? ag.inicio : zonedToUtc(dia, vazio(hora) ? atual.time : String(hora), tenant.timezone);
  const fim = vazio(horaFim) ? new Date(inicio.getTime() + (ag.fim.getTime() - ag.inicio.getTime())) : zonedToUtc(dia, String(horaFim), tenant.timezone);
  if (fim <= inicio) throw badRequest("O término precisa ser depois do início.");
  const fimIntervalo = new Date(fim.getTime() + (ag.fimIntervalo.getTime() - ag.fim.getTime()));
  const moveu = inicio.getTime() !== ag.inicio.getTime();
  const mudouHorario = moveu || fim.getTime() !== ag.fim.getTime();
  if (mudouHorario && !encaixe && (moveu || fimIntervalo > ag.fimIntervalo)) {
    const conflitos = await disponibilidade.verificarConflitos({ tenantId, profissionalId: ag.profissionalId, inicio, fimIntervalo, excluirAgendamentoId: id });
    if (conflitos.length) throw conflict("O novo horário tem conflitos. Confirme o encaixe para continuar.", { conflitos, requerEncaixe: true });
  }
  if (mudouHorario) {
    Object.assign(data, { inicio, fim, fimIntervalo });
    if (encaixe) data.encaixe = true;
    // a presenca confirmada era do horario antigo
    if (moveu) data.presencaConfirmadaEm = null;
  }

  if (valorTotal !== undefined && valorTotal !== null && valorTotal !== "") {
    const novo = toInt(valorTotal, NaN, { min: 0 });
    if (!Number.isFinite(novo)) throw badRequest("Valor inválido.");
    if (ag.pagamentos.some((p) => p.status === "PENDENTE" && p.modo === "ONLINE")) {
      throw badRequest("Este agendamento tem uma cobrança online em aberto. Espere o pagamento (ou cancele a cobrança) antes de mudar o valor.");
    }
    const pago = ag.pagamentos
      .filter((p) => ["APROVADO", "REEMBOLSADO_PARCIAL", "REEMBOLSADO"].includes(p.status))
      .reduce((acc, p) => acc + p.valorBruto, 0);
    if (novo < pago) throw badRequest(`O valor não pode ficar abaixo do que já foi pago (${brl(pago)}). Para devolver dinheiro, use Cancelar com reembolso.`);
    data.ajusteValor = novo - (ag.valorServicos + ag.valorProdutos - ag.desconto);
    data.valorTotal = novo;
  }

  if (!Object.keys(data).length) throw badRequest("Nada para alterar.");
  await prisma.$transaction(async (tx) => {
    await lockProfissional(tx, ag.profissionalId);
    if (mudouHorario && !encaixe) {
      const choques = await sobreposicoes(tx, { tenantId, profissionalId: ag.profissionalId, inicio, fimIntervalo, excluirId: id });
      if (choques.length && (moveu || fimIntervalo > ag.fimIntervalo)) throw conflict("Este horário acabou de ser ocupado. Confirme o encaixe para continuar.", { requerEncaixe: true });
    }
    await tx.agendamento.update({ where: { id }, data });
  });
  log("agenda", "ajustado", { tenantId, id, de: { inicio: ag.inicio, fim: ag.fim, valorTotal: ag.valorTotal }, para: data });
  if (moveu) {
    if (avisar) await dispararAutomacao("AVISO_REAGENDAMENTO", id, { referencia: `${id}:${inicio.toISOString()}` });
    await prisma.automacaoEnvio.deleteMany({ where: { tipo: "LEMBRETE_ATENDIMENTO", referencia: { in: [id, `${id}:2`] } } });
    notificarAgenda(tenantId, id, "reagendado");
  } else {
    notificarAgenda(tenantId, id, "ajustado");
  }
  return obterSerializado(tenantId, id);
}

// ---------- procedimentos do agendamento ----------

/**
 * Inclui, tira ou troca procedimentos de um agendamento ja marcado (ex.: veio fazer mao e decidiu
 * fazer pe e mao). O que continua fica como esta (preco gravado e sessao de pacote); o que sai
 * devolve a sessao do pacote. usarPacote cobre com o pacote da cliente o que ainda nao esta coberto.
 * Duracao so e recalculada quando a lista muda: aplicar pacote nao mexe no horario.
 */
async function editarServicos(tenantId, id, { servicoIds, usarPacote = false, encaixe = false } = {}) {
  const ag = await obter(tenantId, id);
  if (!["CONFIRMADO", "EM_ATENDIMENTO"].includes(ag.status)) throw badRequest("Só dá para mudar os procedimentos de agendamento confirmado ou em atendimento.");
  if (ag.pagamentos.some((p) => p.status === "PENDENTE")) {
    throw badRequest("Este agendamento tem uma cobrança em aberto. Espere o pagamento (ou cancele a cobrança) antes de mudar os procedimentos.");
  }
  const servicos = await disponibilidade.resolverServicos(tenantId, servicoIds, { apenasAtivos: false });
  if (!disponibilidade.profissionaisHabilitados(servicos).includes(ag.profissionalId)) {
    throw badRequest(`${ag.profissional?.nome || "O profissional"} não faz todos esses procedimentos. Confira em Serviços quem faz cada um.`);
  }

  // casa cada servico pedido com um item que ja estava no agendamento
  const sobra = [...ag.servicos];
  const plano = servicos.map((s) => {
    const i = sobra.findIndex((it) => it.servicoId === s.id);
    return { servico: s, item: i >= 0 ? sobra.splice(i, 1)[0] : null };
  });
  const removidos = sobra;
  for (const p of plano) if (!p.item && !p.servico.ativo) throw badRequest(`${p.servico.nome} está inativo.`);
  const mudouLista = removidos.length > 0 || plano.some((p) => !p.item);

  let itens = plano.map((p, ordem) =>
    p.item
      ? { itemId: p.item.id, servicoId: p.item.servicoId, nome: p.item.nome, preco: p.item.preco, duracaoMin: p.item.duracaoMin, intervaloMin: p.item.intervaloMin, ordem, pacoteSaldoId: p.item.pacoteSaldoId, valorPacote: p.item.valorPacote, pacoteDevolvido: p.item.pacoteDevolvido }
      : { itemId: null, servicoId: p.servico.id, nome: p.servico.nome, preco: p.servico.preco, duracaoMin: p.servico.duracaoMin, intervaloMin: p.servico.intervaloMin, ordem, pacoteSaldoId: null, valorPacote: 0, pacoteDevolvido: false }
  );
  const horarios = disponibilidade.calcularHorarios(ag.inicio, itens);
  const pago = ag.pagamentos
    .filter((p) => ["APROVADO", "REEMBOLSADO_PARCIAL", "REEMBOLSADO"].includes(p.status))
    .reduce((acc, p) => acc + p.valorBruto, 0);

  let cobertos = 0;
  await prisma.$transaction(
    async (tx) => {
      await lockProfissional(tx, ag.profissionalId);
      if (mudouLista && horarios.fimIntervalo > ag.fimIntervalo && !encaixe) {
        const choques = await sobreposicoes(tx, { tenantId, profissionalId: ag.profissionalId, inicio: ag.inicio, fimIntervalo: horarios.fimIntervalo, excluirId: id });
        if (choques.length) throw conflict("Com esses procedimentos o atendimento passa por cima de outro agendamento. Confirme o encaixe para continuar.", { requerEncaixe: true });
      }
      for (const r of removidos) {
        if (r.pacoteSaldoId && !r.pacoteDevolvido) {
          await tx.pacoteClienteSaldo.updateMany({ where: { id: r.pacoteSaldoId, usado: { gt: 0 } }, data: { usado: { decrement: 1 } } });
        }
      }
      if (removidos.length) await tx.agendamentoServico.deleteMany({ where: { id: { in: removidos.map((r) => r.id) } } });

      if (usarPacote) {
        const semPacote = itens.filter((i) => !i.pacoteSaldoId || i.pacoteDevolvido);
        const r = await pacotes.consumirNoAgendamento(tx, { tenantId, clienteId: ag.clienteId, itensServico: semPacote, inicio: ag.inicio });
        cobertos = r.cobertos;
        itens = itens.map((i) => r.itens.find((x) => x.ordem === i.ordem) || i);
      }

      for (const i of itens) {
        const dados = { ordem: i.ordem, preco: i.preco, pacoteSaldoId: i.pacoteSaldoId, valorPacote: i.valorPacote, pacoteDevolvido: i.pacoteDevolvido };
        if (i.itemId) await tx.agendamentoServico.update({ where: { id: i.itemId }, data: dados });
        else await tx.agendamentoServico.create({ data: { agendamentoId: id, servicoId: i.servicoId, nome: i.nome, duracaoMin: i.duracaoMin, intervaloMin: i.intervaloMin, ...dados } });
      }

      const valorServicos = itens.reduce((acc, i) => acc + i.preco, 0);
      const desconto = Math.min(ag.desconto, valorServicos + ag.valorProdutos);
      // ajuste manual era sobre a lista antiga: com outro valor de servicos ele deixa de valer
      const ajusteValor = valorServicos === ag.valorServicos ? ag.ajusteValor : 0;
      const valorTotal = Math.max(0, valorServicos + ag.valorProdutos - desconto + ajusteValor);
      if (valorTotal < pago) {
        throw badRequest(`O novo valor (${brl(valorTotal)}) fica abaixo do que já foi pago (${brl(pago)}). Para devolver dinheiro, use Cancelar com reembolso.`);
      }
      await tx.agendamento.update({
        where: { id },
        data: {
          valorServicos,
          desconto,
          ajusteValor,
          valorTotal,
          ...(mudouLista ? { fim: horarios.fim, fimIntervalo: horarios.fimIntervalo, encaixe: ag.encaixe || Boolean(encaixe) } : {}),
        },
      });
    },
    { timeout: 20000 }
  );

  log("agenda", "servicos_editados", { tenantId, id, de: ag.servicos.map((s) => s.nome), para: itens.map((i) => i.nome), cobertosPacote: cobertos });
  notificarAgenda(tenantId, id, "ajustado");
  return { ...(await obterSerializado(tenantId, id)), pacotesUsados: cobertos };
}

// Agendamentos futuros da cliente com procedimento que o pacote dela pode cobrir (pacote vendido
// depois de ja ter marcado as sessoes). Simula o consumo em ordem de data para mostrar o que cabe.
async function agendamentosParaPacote(tenantId, clienteId) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const saldos = await prisma.pacoteClienteSaldo.findMany({
    where: { pacoteCliente: { tenantId, clienteId, status: { not: "CANCELADO" } } },
    include: { pacoteCliente: { select: { validoAte: true } } },
  });
  const restante = saldos.filter((s) => s.usado < s.total).map((s) => ({ servicoId: s.servicoId, livre: s.total - s.usado, validoAte: s.pacoteCliente.validoAte }));
  if (!restante.length) return [];
  const futuros = await prisma.agendamento.findMany({
    where: { tenantId, clienteId, status: "CONFIRMADO", inicio: { gte: zonedToUtc(zonedParts(new Date(), tenant.timezone).date, "00:00", tenant.timezone) } },
    include: { servicos: { orderBy: { ordem: "asc" } }, pagamentos: true, profissional: { select: { nome: true } } },
    orderBy: { inicio: "asc" },
  });
  const lista = [];
  for (const a of futuros) {
    if (a.pagamentos.some((p) => p.status === "PENDENTE")) continue;
    const itens = a.servicos.map((s) => {
      const jaCoberto = Boolean(s.pacoteSaldoId && !s.pacoteDevolvido);
      const saldo = jaCoberto ? null : restante.find((r) => r.servicoId === s.servicoId && r.livre > 0 && (!r.validoAte || r.validoAte >= a.inicio));
      if (saldo) saldo.livre -= 1;
      return { nome: s.nome, preco: s.preco, jaCoberto, cabe: Boolean(saldo) };
    });
    if (!itens.some((i) => i.cabe)) continue;
    const p = zonedParts(a.inicio, tenant.timezone);
    lista.push({ id: a.id, data: p.date, hora: p.time, profissional: a.profissional?.nome || "", valorTotal: a.valorTotal, itens });
  }
  return lista;
}

/** Usa o pacote da cliente nos agendamentos escolhidos (os procedimentos continuam os mesmos). */
async function aplicarPacote(tenantId, clienteId, agendamentoIds = []) {
  const ags = await prisma.agendamento.findMany({
    where: { tenantId, clienteId, id: { in: (agendamentoIds || []).map(String) } },
    include: { servicos: { orderBy: { ordem: "asc" } } },
    orderBy: { inicio: "asc" },
  });
  if (!ags.length) throw badRequest("Escolha os agendamentos.");
  const resultado = [];
  for (const a of ags) {
    try {
      const r = await editarServicos(tenantId, a.id, { servicoIds: a.servicos.map((s) => s.servicoId), usarPacote: true });
      resultado.push({ id: a.id, ok: true, pacotesUsados: r.pacotesUsados, valorTotal: r.valorTotal });
    } catch (error) {
      resultado.push({ id: a.id, ok: false, erro: error.message });
    }
  }
  return { sessoesUsadas: resultado.reduce((acc, r) => acc + (r.pacotesUsados || 0), 0), resultado };
}

// ---------- reagendamento ----------

/**
 * Reagendamento (escopo 4.5 e 6.7).
 * porCliente=true (portal/agente): so horarios oferecidos; fora do prazo aplica regra de cancelamento
 * fora do prazo e cria novo agendamento com novo pagamento.
 * porCliente=false (estabelecimento): mantem pagamento vinculado; permite encaixe confirmado.
 */
async function simularReagendamento(tenantId, id, { porCliente = true } = {}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  if (!porCliente) return { mantemPagamento: true, exigeNovoPagamento: false, descricao: "Reagendamento pelo estabelecimento mantem o pagamento vinculado." };
  const calc = politica.calcularReembolso({ agendamento: ag, pagamentos: ag.pagamentos, tenant, tipo: "CANCELAMENTO" });
  if (calc.regra === "DENTRO_PRAZO" || ag.status === "AGUARDANDO_PAGAMENTO") {
    return { mantemPagamento: true, exigeNovoPagamento: false, descricao: "Dentro do prazo: o pagamento acompanha o novo horário." };
  }
  return {
    mantemPagamento: false,
    exigeNovoPagamento: true,
    reembolso: calc,
    descricao: `Fora do prazo: ${calc.descricao} O novo horário exige um novo pagamento.`,
  };
}

async function reagendar(tenantId, id, input) {
  const { porCliente = false, encaixe = false } = input;
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  if (!["AGUARDANDO_PAGAMENTO", "CONFIRMADO"].includes(ag.status)) throw badRequest("Este agendamento nao pode ser reagendado.");

  const profissionalId = input.profissionalId || ag.profissionalId;
  const servicos = await disponibilidade.resolverServicos(
    tenantId,
    ag.servicos.map((s) => s.servicoId),
    { apenasAtivos: false }
  );
  if (!disponibilidade.profissionaisHabilitados(servicos).includes(profissionalId)) {
    throw badRequest("Este profissional nao realiza todos os servicos do agendamento.");
  }
  // usa a duracao gravada no agendamento (nao muda se o cadastro do servico mudou)
  const itens = ag.servicos.map((s) => ({ duracaoMin: s.duracaoMin, intervaloMin: s.intervaloMin }));
  const inicio = parseInicio(input, tenant.timezone);
  const horarios = disponibilidade.calcularHorarios(inicio, itens);

  if (porCliente) {
    const valido = await disponibilidade.validarHorarioOferecido({
      tenantId,
      servicos: servicos.map((s, i) => ({ ...s, duracaoMin: itens[i].duracaoMin, intervaloMin: itens[i].intervaloMin })),
      profissionalId,
      inicio,
      excluirAgendamentoId: id,
    });
    if (!valido) throw conflict("Este horário não está disponível. Escolha outro horário.");

    const simulacao = await simularReagendamento(tenantId, id, { porCliente: true });
    if (simulacao.exigeNovoPagamento) {
      // Cria o novo horario ANTES de cancelar o antigo: se o horario for tomado nesse meio
      // tempo, o cliente continua com o agendamento original e nada e devolvido a toa.
      const novo = await criar({
        tenantId,
        origem: input.origem || "SITE",
        clienteId: ag.clienteId,
        servicoIds: ag.servicos.map((s) => s.servicoId),
        profissionalId,
        inicio: inicio.toISOString(),
        produtos: ag.produtos.filter((p) => !p.adicionadoNoAtendimento).map((p) => ({ produtoId: p.produtoId, quantidade: p.quantidade })),
        observacoes: ag.observacoes,
        ignorarAgendamentoId: id,
      });
      // aplica a regra de cancelamento fora do prazo no agendamento antigo
      await cancelar(tenantId, id, { tipo: "CANCELAMENTO", motivo: "Reagendado pelo cliente fora do prazo", notificar: false });
      return { agendamento: novo, novoAgendamento: true, reembolso: simulacao.reembolso };
    }
  } else {
    const conflitos = await disponibilidade.verificarConflitos({ tenantId, profissionalId, inicio, fimIntervalo: horarios.fimIntervalo, excluirAgendamentoId: id });
    if (conflitos.length && !encaixe) {
      throw conflict("O novo horario tem conflitos. Confirme o encaixe para continuar.", { conflitos, requerEncaixe: true });
    }
  }

  await prisma.$transaction(async (tx) => {
    await lockProfissional(tx, profissionalId);
    if (!encaixe) {
      const choques = await sobreposicoes(tx, { tenantId, profissionalId, inicio: horarios.inicio, fimIntervalo: horarios.fimIntervalo, excluirId: id });
      if (choques.length) throw conflict("Este horário acabou de ser ocupado. Escolha outro horário.");
    }
    await tx.agendamento.update({
      where: { id },
      data: { inicio: horarios.inicio, fim: horarios.fim, fimIntervalo: horarios.fimIntervalo, profissionalId, encaixe: Boolean(encaixe) || ag.encaixe, presencaConfirmadaEm: null },
    });
  });

  await dispararAutomacao("AVISO_REAGENDAMENTO", id, { referencia: `${id}:${horarios.inicio.toISOString()}` });
  // permite novo lembrete antes do atendimento no novo horario
  await prisma.automacaoEnvio.deleteMany({ where: { tipo: "LEMBRETE_ATENDIMENTO", referencia: { in: [id, `${id}:2`] } } });
  notificarAgenda(tenantId, id, "reagendado");
  return { agendamento: await obterSerializado(tenantId, id), novoAgendamento: false };
}

async function reenviarLink(tenantId, id) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const ag = await obter(tenantId, id);
  if (ag.status !== "AGUARDANDO_PAGAMENTO") throw badRequest("Este agendamento nao esta aguardando pagamento.");
  const pagamento = ag.pagamentos.find((p) => p.status === "PENDENTE");
  if (!pagamento) throw createAppError("Cobranca pendente nao encontrada.", 404);
  const minutos = Math.max(0, Math.ceil((new Date(ag.expiraEm) - Date.now()) / 60000));
  await enviarTexto(
    tenantId,
    ag.cliente.telefone,
    `Oi, ${ag.cliente.nome.split(" ")[0]}! Segue o link para pagamento do seu agendamento de ${ag.servicos.map((s) => s.nome).join(" + ")} em ${formatDateBr(
      ag.inicio,
      tenant.timezone
    )} às ${formatTimeBr(ag.inicio, tenant.timezone)} (${pagamento.valorBruto < ag.valorTotal ? `sinal de ${brl(pagamento.valorBruto)}; o restante é pago no dia` : brl(ag.valorTotal)}). A reserva expira em ${minutos} minutos: ${pagamento.linkPagamento}`,
    { autor: "SISTEMA", clienteId: ag.clienteId }
  );
  return { enviado: true };
}

async function registrarPagamentoNoLocal(tenantId, id, { forma }) {
  const ag = await obter(tenantId, id);
  if (ag.status !== "AGUARDANDO_PAGAMENTO") throw badRequest("Este agendamento nao esta aguardando pagamento.");
  const pendente = ag.pagamentos.find((p) => p.status === "PENDENTE");
  if (pendente) await prisma.pagamento.update({ where: { id: pendente.id }, data: { status: "CANCELADO" } });
  if (forma === "PIX") {
    const pg = await pagamentos.criarPagamentoOnline(null, { tenantId, clienteId: ag.clienteId, agendamentoId: id, valor: ag.valorTotal, origem: "MANUAL", descricao: "Pix no local" });
    await prisma.pagamento.update({ where: { id: pg.id }, data: { modo: "LOCAL" } });
    await pagamentos.gerarPix(pg.id);
    return obterSerializado(tenantId, id);
  }
  const pg = await pagamentos.registrarPagamentoLocal(null, { tenantId, clienteId: ag.clienteId, agendamentoId: id, valor: ag.valorTotal, forma, origem: "MANUAL" });
  await prisma.agendamento.update({ where: { id }, data: { modoPagamento: "LOCAL" } });
  await confirmarPorPagamento(id, pg);
  return obterSerializado(tenantId, id);
}

module.exports = {
  INCLUDE_COMPLETO,
  serializar,
  obter,
  obterSerializado,
  criar,
  confirmarPorPagamento,
  expirarReservas,
  iniciar,
  adicionarProduto,
  previaFinalizacao,
  finalizar,
  simularCancelamento,
  cancelar,
  excluir,
  simularReagendamento,
  reagendar,
  reenviarLink,
  registrarPagamentoNoLocal,
  valorEmAberto,
  aceitaPagarNoLocal,
  valorDaReserva,
  clienteExigeSinal,
  ajustar,
  receberPagamento,
  mudarParaPagarNoLocal,
  editarServicos,
  agendamentosParaPacote,
  aplicarPacote,
  confirmarPresenca,
  registrarSinal,
};
