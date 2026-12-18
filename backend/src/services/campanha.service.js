// Campanha de divulgacao pelo WhatsApp oficial (pedido da Dra. Barbara, Black Friday 26/11/2026).
// 1) O assistente dispara o template de MARKETING aprovado ("Oi, {{1}}! ... Esta por ai?").
// 2) A cliente responde: a janela de 24h abre e o sistema manda as mensagens de seguimento da
//    campanha como texto livre, sem template, com uma pausa curta entre elas.
// 3) A resposta seguinte (ex.: "rosto") vai para a IA, que ve a campanha no historico e o contexto.
const prisma = require("../lib/prisma");
const env = require("../config/env");
const { normalizePhone, log } = require("../lib/helpers");
const { dayRangeUtc } = require("../lib/time");
const { saudacaoDoHorario, outroDia, comSaudacao } = require("../lib/saudacao");
const { sendMetaTemplate, sendMetaImage } = require("./whatsapp/providers");
const { getAgenteConfig, obterConversa, registrarMensagem, enviarTexto } = require("./whatsapp/whatsapp.service");

// Resposta ao template vale por 7 dias (a Meta manda a resposta da cliente a qualquer tempo).
const VALIDADE_RESPOSTA_MS = 7 * 86400000;
// Pausa entre as mensagens de seguimento (a Dra mandava uma em seguida da outra).
const PAUSA_SEGUIMENTO_MS = Number(process.env.CAMPANHA_PAUSA_MS || 4000);
// "Nao tenho interesse", "pare", "sair": nao manda a oferta; a IA responde com educacao.
const RECUSA = /\b(n[aã]o\s+(tenho\s+)?interess|n[aã]o\s+quero|pare\b|parar\b|sair\b|remover|descadastr|n[aã]o\s+me\s+mand|bloque)/i;
// Mensagem que e so cumprimento/confirmacao de presenca: "Boa tarde", "Sim estou", "Tudo sim e com vc?".
const CUMPRIMENTO =
  /^(?:\s*(?:oi+e?|ol[aá]|opa|bo[ma]\s+(?:dia|tarde|noite)|tudo|bem|bom|[oó]timo|certo|tranquilo|j[oó]ia|e|com|voc[eê]|vc|c|estou|estamos|to|t[oô]|sim|s|claro|pode|posso|podemos|falar|fala|mandar|manda|enviar|dizer|ok|okay|blz|beleza|aqui|por|a[ií]|presente|gra[cç]as|a|deus|obrigad[ao]|certeza|rs+|kk+|[\p{Extended_Pictographic}️‍]+)\s*)+$/iu;
function soCumprimento(texto) {
  const t = String(texto || "").toLowerCase().replace(/[!?.,;:…~*()"'-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return true;
  return t.length <= 60 && CUMPRIMENTO.test(t);
}
// Status do agendamento que conta como "passou" pela clinica.
const ATENDIDA = ["CONCLUIDO", "EM_ATENDIMENTO", "CONFIRMADO"];

const emAndamento = new Set(); // conversas recebendo o seguimento agora (a IA espera)

function variantes(telefone) {
  const d = normalizePhone(telefone);
  const v = new Set([d]);
  if (/^55\d{2}9\d{8}$/.test(d)) v.add(d.slice(0, 4) + d.slice(5));
  if (/^55\d{2}\d{8}$/.test(d)) v.add(d.slice(0, 4) + "9" + d.slice(4));
  return [...v];
}

// "MARIA DA SILVA" -> "Maria". Nome que nao parece nome (numero, vazio) volta vazio.
function primeiroNome(nome) {
  const p = String(nome || "").trim().split(/\s+/)[0] || "";
  if (!/^\p{L}[\p{L}'-]{1,}$/u.test(p)) return "";
  return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
}

const semAcento = (v) => String(v || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

async function acharCampanha(tenantId, nome) {
  const ativas = await prisma.campanha.findMany({ where: { tenantId, ativa: true }, orderBy: { createdAt: "desc" } });
  if (!ativas.length) return { erro: "Nenhuma campanha cadastrada para este estabelecimento." };
  if (!nome) return ativas.length === 1 ? { campanha: ativas[0] } : { erro: `Qual campanha? Opcoes: ${ativas.map((c) => c.nome).join(", ")}` };
  const alvo = semAcento(nome);
  const c = ativas.find((x) => semAcento(x.nome) === alvo) || ativas.find((x) => semAcento(x.nome).includes(alvo) || alvo.includes(semAcento(x.nome)));
  return c ? { campanha: c } : { erro: `Campanha "${nome}" nao encontrada. Opcoes: ${ativas.map((x) => x.nome).join(", ")}` };
}

/**
 * Clientes que vao receber. Filtros (combinaveis):
 * - atendidas_de/atendidas_ate (AAAA-MM-DD): passaram pela clinica no periodo (horario ja aconteceu);
 * - nomes: so estas clientes;
 * - todas: todo o cadastro com telefone.
 * Fica de fora: sem telefone, sem nome, cadastro mesclado, numero da equipe e quem ja recebeu.
 */
async function publico(tenant, campanha, filtro = {}) {
  const tenantId = tenant.id;
  let ids = null;
  if (filtro.atendidas_de || filtro.atendidas_ate) {
    const de = dayRangeUtc(filtro.atendidas_de || filtro.atendidas_ate, tenant.timezone).start;
    const ate = dayRangeUtc(filtro.atendidas_ate || filtro.atendidas_de, tenant.timezone).end;
    const ags = await prisma.agendamento.findMany({
      where: { tenantId, status: { in: ATENDIDA }, inicio: { gte: de, lt: new Date(Math.min(ate.getTime(), Date.now())) } },
      select: { clienteId: true },
    });
    ids = [...new Set(ags.map((a) => a.clienteId).filter(Boolean))];
  }
  let clientes = await prisma.cliente.findMany({
    where: { tenantId, mescladoEmId: null, telefone: { not: null }, ...(ids ? { id: { in: ids } } : {}) },
    select: { id: true, nome: true, telefone: true },
    orderBy: { nome: "asc" },
  });
  if (filtro.nomes?.length) {
    const alvos = filtro.nomes.map(semAcento).filter(Boolean);
    clientes = clientes.filter((c) => alvos.some((a) => semAcento(c.nome) === a || semAcento(c.nome).startsWith(a)));
  } else if (!ids && !filtro.todas) {
    return { erro: "Diga para quem: clientes atendidas num periodo (atendidas_de/atendidas_ate), nomes ou todas=true." };
  }

  const config = await getAgenteConfig(tenantId);
  const equipe = new Set(
    [...(config.alertasNumeros || []), ...(await prisma.numeroAutorizado.findMany({ where: { tenantId }, select: { telefone: true } })).map((n) => n.telefone)].flatMap(variantes)
  );
  const jaRecebeu = new Set(
    (await prisma.campanhaEnvio.findMany({ where: { campanhaId: campanha.id, status: { not: "FALHOU" } }, select: { telefone: true } })).map((e) => e.telefone).flatMap(variantes)
  );
  const futuros = new Set(
    (
      await prisma.agendamento.findMany({
        where: { tenantId, clienteId: { in: clientes.map((c) => c.id) }, status: { in: ["CONFIRMADO", "AGUARDANDO_PAGAMENTO"] }, inicio: { gt: new Date() } },
        select: { clienteId: true },
      })
    ).map((a) => a.clienteId)
  );

  const vistos = new Set();
  const lista = [];
  const fora = { semNome: [], jaRecebeu: [], equipe: [] };
  for (const c of clientes) {
    const telefone = normalizePhone(c.telefone);
    if (!/^\d{10,15}$/.test(telefone) || vistos.has(telefone)) continue;
    vistos.add(telefone);
    if (variantes(telefone).some((v) => equipe.has(v))) fora.equipe.push(c.nome);
    else if (variantes(telefone).some((v) => jaRecebeu.has(v))) fora.jaRecebeu.push(c.nome);
    else if (!primeiroNome(c.nome)) fora.semNome.push(c.nome || telefone);
    else lista.push({ clienteId: c.id, nome: c.nome, primeiroNome: primeiroNome(c.nome), telefone, temHorarioMarcado: futuros.has(c.id) });
  }
  if (filtro.sem_horario_marcado) {
    const comHorario = lista.filter((c) => c.temHorarioMarcado);
    return { lista: lista.filter((c) => !c.temHorarioMarcado), fora: { ...fora, comHorarioMarcado: comHorario.map((c) => c.nome) } };
  }
  return { lista, fora };
}

/**
 * Conta da Meta com pagamento pendente (erro 131042): a Meta aceita o envio e descarta depois, entao a
 * campanha inteira falharia. Olha o ultimo template com retorno de entrega do estabelecimento.
 */
async function bloqueioMeta(tenantId) {
  const ultimo = await prisma.mensagem.findFirst({
    where: { conversa: { tenantId }, autor: "SISTEMA", statusEnvio: { not: null }, createdAt: { gt: new Date(Date.now() - 2 * 86400000) } },
    orderBy: { createdAt: "desc" },
    select: { statusEnvio: true, erroEnvio: true },
  });
  if (ultimo?.statusEnvio === "failed" && /131042|payment/i.test(ultimo.erroEnvio || "")) {
    return "A conta do WhatsApp na Meta esta com pagamento pendente: nenhuma mensagem de modelo esta chegando nas clientes (lembretes tambem nao). Quem administra a conta precisa acertar o pagamento no Meta Business (Faturamento). Depois disso e so pedir de novo.";
  }
  return null;
}

/** Manda o template para cada cliente da lista, em sequencia. No fim avisa quem pediu (se houver). */
async function disparar(tenant, campanha, lista, { avisarTelefone = null, disparadoPor = null } = {}) {
  const config = await getAgenteConfig(tenant.id);
  if (config.whatsappProvider !== "meta") throw new Error("Campanha so funciona no WhatsApp oficial (Meta).");
  let enviados = 0;
  const falhas = [];
  for (const c of lista) {
    let envio;
    try {
      envio = await prisma.campanhaEnvio.create({ data: { campanhaId: campanha.id, tenantId: tenant.id, clienteId: c.clienteId, nome: c.nome, telefone: c.telefone, disparadoPor } });
    } catch (_e) {
      // ja recebeu (ou falhou antes): tenta de novo so se tinha falhado
      envio = await prisma.campanhaEnvio.findUnique({ where: { campanhaId_telefone: { campanhaId: campanha.id, telefone: c.telefone } } });
      if (!envio || envio.status !== "FALHOU") continue;
      await prisma.campanhaEnvio.update({ where: { id: envio.id }, data: { status: "ENVIADO", erro: null, entrega: null, enviadoEm: new Date(), disparadoPor } });
    }
    try {
      if (env.whatsappDryRun) throw Object.assign(new Error("dry_run"), { dryRun: true });
      const r = await sendMetaTemplate(config.whatsappConfig, { to: c.telefone, name: campanha.template, language: campanha.idioma, params: [c.primeiroNome] });
      const conversa = await obterConversa(tenant.id, c.telefone, "ATENDIMENTO", { clienteId: c.clienteId });
      await registrarMensagem(conversa, { autor: "SISTEMA", texto: campanha.textoTemplate.replace(/\{\{1\}\}/g, c.primeiroNome), externalId: r.externalId });
      await prisma.campanhaEnvio.update({ where: { id: envio.id }, data: { externalId: r.externalId } });
      enviados += 1;
    } catch (error) {
      await prisma.campanhaEnvio.update({ where: { id: envio.id }, data: { status: "FALHOU", erro: String(error.message).slice(0, 300) } });
      falhas.push({ nome: c.nome, erro: error.message });
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  log("campanha", "disparo", { tenantId: tenant.id, campanha: campanha.nome, enviados, falhas: falhas.length });
  if (avisarTelefone) {
    const linhas = [`Campanha "${campanha.nome}": ${enviados} mensage${enviados === 1 ? "m enviada" : "ns enviadas"}.`];
    if (falhas.length) linhas.push(`${falhas.length} não ${falhas.length === 1 ? "saiu" : "saíram"}: ${falhas.slice(0, 8).map((f) => f.nome).join(", ")}${falhas.length > 8 ? "..." : ""} (${falhas[0].erro}).`);
    linhas.push("Quando cada cliente responder, o sistema manda as outras mensagens da campanha sozinho. Para ver quem recebeu e quem respondeu, me pergunte o resultado da campanha.");
    await enviarTexto(tenant.id, avisarTelefone, linhas.join("\n\n"), { autor: "AGENTE", canal: "GESTAO" }).catch(() => {});
  }
  return { enviados, falhas };
}

/** Status de entrega da Meta (webhook) para o template da campanha. */
async function registrarEntrega(evento) {
  if (!evento.messageId || !evento.status) return;
  const envio = await prisma.campanhaEnvio.findFirst({ where: { externalId: evento.messageId }, select: { id: true, entrega: true, status: true } });
  if (!envio || envio.entrega === "failed") return;
  const ordem = { sent: 1, delivered: 2, read: 3 };
  const falhou = evento.status === "failed";
  if (!falhou && (ordem[evento.status] || 0) <= (ordem[envio.entrega] || 0)) return;
  await prisma.campanhaEnvio.update({
    where: { id: envio.id },
    data: { entrega: evento.status, ...(falhou && envio.status === "ENVIADO" ? { status: "FALHOU", erro: evento.erro || "a Meta nao entregou" } : {}) },
  });
}

async function envioAguardandoResposta(tenantId, telefone) {
  return prisma.campanhaEnvio.findFirst({
    where: { tenantId, telefone: { in: variantes(telefone) }, status: "ENVIADO", enviadoEm: { gt: new Date(Date.now() - VALIDADE_RESPOSTA_MS) } },
    include: { campanha: true },
    orderBy: { enviadoEm: "desc" },
  });
}

/**
 * Cliente respondeu ao template: manda o seguimento (texto livre, a janela abriu agora).
 * true = tratado aqui, a IA nao responde esta mensagem.
 * agendarIa(conversaId) e chamado no fim se ela escreveu mais alguma coisa durante o seguimento.
 */
async function tratarResposta(tenant, conversa, texto, { agendarIa } = {}) {
  if (conversa.canal !== "ATENDIMENTO") return false;
  if (emAndamento.has(conversa.id)) return true; // a IA responde depois do seguimento
  const envio = await envioAguardandoResposta(tenant.id, conversa.telefone);
  if (!envio) return false;

  // Recusa, ou a equipe ja esta conversando com ela: nao empurra a oferta.
  const equipeFalando = await prisma.mensagem.findFirst({
    where: { conversaId: conversa.id, autor: "HUMANO", createdAt: { gt: envio.enviadoEm } },
    select: { id: true },
  });
  const recusou = RECUSA.test(String(texto || ""));
  // Atendimento consultivo (Studio Bella, pedido do Joao/SMG em 16/12/2026): nada de despejar a oferta
  // pronta na primeira resposta. A IA responde o cumprimento e puxa conversa, com o contexto da campanha.
  const cfg = await prisma.agenteConfig.findUnique({ where: { tenantId: tenant.id }, select: { atendimentoAcolhedor: true } });
  const conversaPelaIa = Boolean(cfg?.atendimentoAcolhedor) && !recusou && !equipeFalando;
  const semSeguimento = recusou || Boolean(equipeFalando) || !envio.campanha.seguimento.length || conversaPelaIa;
  const marcado = await prisma.campanhaEnvio.updateMany({
    where: { id: envio.id, status: "ENVIADO" },
    data: { status: semSeguimento && !conversaPelaIa ? "SEM_SEGUIMENTO" : "RESPONDEU", respondeuEm: new Date() },
  });
  if (!marcado.count) return false; // outra mensagem dela ja tratou
  log("campanha", semSeguimento ? "resposta_sem_seguimento" : "resposta", { tenantId: tenant.id, conversaId: conversa.id, campanha: envio.campanha.nome, recusou });
  if (semSeguimento) return false;

  const inicio = new Date();
  // respondeu o template num dia depois do envio: a primeira mensagem abre com "Oi, bom dia!"
  const saudacao = outroDia(envio.enviadoEm, tenant.timezone, inicio) ? saudacaoDoHorario(tenant.timezone, inicio) : null;
  emAndamento.add(conversa.id);
  (async () => {
    try {
      for (const [i, parte] of envio.campanha.seguimento.entries()) {
        await new Promise((r) => setTimeout(r, i === 0 ? Math.min(PAUSA_SEGUIMENTO_MS, 2500) : PAUSA_SEGUIMENTO_MS));
        const texto = i === 0 && saudacao ? comSaudacao(parte, saudacao) : parte;
        await enviarTexto(tenant.id, conversa.telefone, texto, { autor: "AGENTE", clienteId: conversa.clienteId || envio.clienteId || undefined });
      }
    } catch (error) {
      log("campanha", "seguimento_erro", { conversaId: conversa.id, erro: error.message });
    } finally {
      emAndamento.delete(conversa.id);
    }
    // ela escreveu mais alguma coisa enquanto o seguimento saia: a IA responde agora, a nao ser que
    // seja so cumprimento ("Sim estou", "Tudo sim e com vc?"). Nesse caso a pergunta do seguimento
    // ("rosto ou corpo?") ja e a resposta, e a IA repetia a pergunta ou presumia "rosto" (02/12).
    const depois = await prisma.mensagem.findMany({ where: { conversaId: conversa.id, autor: "CLIENTE", createdAt: { gt: inicio } }, select: { texto: true } });
    if (depois.length && agendarIa && !depois.every((m) => soCumprimento(m.texto))) agendarIa(conversa.id);
  })();
  return true;
}

// Cliente que respondeu a campanha mas nao quer nada agora (pedido da Dra, 02/12/2026: Ana Torres
// disse "Nao penso em nenhum" e a IA seguiu oferecendo). O sistema encerra com a frase da Dra, sem IA.
const NAO_QUER = new RegExp(
  [
    RECUSA,
    /n[aã]o\s+(penso|pensei|pensando|escolhi|estou\s+pensando|to\s+pensando)\s+(em\s+)?nenhum/,
    /^\s*nenhum[a]?\s*(no\s+momento|por\s+enquanto|agora)?\s*[.!]*\s*$/,
    // 02/12 Bianca: "no momento nenhum" passava direto e a IA seguia oferecendo
    /(no\s+momento|por\s+enquanto|agora|hoje|acho\s+que|por\s+ora)\s*,?\s*(n[aã]o\s*,?\s*)?nenhum/,
    /^\s*(n[aã]o\s*,?\s*)?nenhum[a]?\s*,?\s*(n[aã]o|obrigad[ao]|rs|kk+)?\s*[.!]*\s*$/,
    /(^|\s)agora\s+n[aã]o/,
    /(por\s+enquanto|no\s+momento)\s+(eu\s+)?n[aã]o/,
    /vou\s+pensar/,
    /depois\s+(eu\s+)?(vejo|falo|te\s+chamo|penso|entro)/,
    /n[aã]o\s+(estou\s+|to\s+|tô\s+)?precis/,
    /obrigad[ao],?\s+(mas\s+)?n[aã]o/,
    // 02/12 Cilene: "Não obrigada"
    /^\s*n[aã]o\s*[,.!]*\s*(muito\s+)?(obrigad[ao]|valeu|grat[ao]|agrade[cç]o)/,
    /\bdispenso\b/,
  ]
    .map((r) => r.source)
    .join("|"),
  "i"
);
const QUER_ALGO = /\b(quero|queria|quer[oi]a|agendar|marcar|vou\s+querer|gostaria)\b/i;
// So agradecimento de despedida: "Perfeito, obrigada!", "ok, muito obrigada 😊", "valeu".
const SO_AGRADECE =
  /^\s*((ok|okay|perfeito|certo|entendi|ah|t[aá]\s+bom|t[aá]|beleza|blz|show|[oó]timo|maravilha|combinado|imagina)\s*[,.!]*\s*)*(muito\s+)?(obrigad[ao]|valeu|grat[ao]|agrade[cç]o)(\s+(viu|mesmo|tamb[eé]m|pela\s+aten[cç][aã]o|por\s+tudo))*\s*[,.!]*\s*[\p{Extended_Pictographic}️‍\s]*$/iu;
const ENCERRAMENTO = "Tá bom! Obrigada pela atenção, qualquer coisa estamos à disposição 💜";

async function encerrarSeNaoQuer(tenant, conversa, texto) {
  if (conversa.canal !== "ATENDIMENTO") return false;
  const t = String(texto || "").trim();
  if (!t || t.length > 80 || t.includes("?")) return false;
  const naoQuer = NAO_QUER.test(t) && !(QUER_ALGO.test(t) && !RECUSA.test(t)); // "nao, obrigada... quero o botox" vai para a IA
  const agradeceu = SO_AGRADECE.test(t);
  if (!naoQuer && !agradeceu) return false;
  const envio = await envioRespondido(tenant.id, conversa.telefone);
  if (!envio) return false;
  if (!naoQuer) {
    // So agradeceu ("Perfeito, obrigada!"): encerra se a ultima fala nossa nao era uma pergunta
    // (02/12 Ana Carolina: disse que nao conseguia agendar agora, agradeceu e a IA ofereceu mais promocao).
    const ultima = await prisma.mensagem.findFirst({ where: { conversaId: conversa.id, autor: { in: ["AGENTE", "HUMANO"] } }, orderBy: { createdAt: "desc" }, select: { texto: true } });
    if (!ultima || ultima.texto.includes("?")) return false;
  }
  const jaEncerrou = await prisma.mensagem.findFirst({ where: { conversaId: conversa.id, texto: ENCERRAMENTO, createdAt: { gt: envio.enviadoEm } }, select: { id: true } });
  if (jaEncerrou) return false; // voltou a falar depois: a IA atende normalmente
  await prisma.campanhaEnvio.update({ where: { id: envio.id }, data: { status: "SEM_SEGUIMENTO" } });
  await enviarTexto(tenant.id, conversa.telefone, ENCERRAMENTO, { autor: "AGENTE", clienteId: conversa.clienteId || envio.clienteId || undefined });
  log("campanha", "encerrada_nao_quer", { tenantId: tenant.id, conversaId: conversa.id });
  return true;
}

/** Campanha a que esta cliente respondeu nos ultimos 7 dias (ou null). */
async function envioRespondido(tenantId, telefone) {
  return prisma.campanhaEnvio.findFirst({
    where: { tenantId, telefone: { in: variantes(telefone) }, status: { in: ["RESPONDEU", "SEM_SEGUIMENTO"] }, respondeuEm: { gt: new Date(Date.now() - VALIDADE_RESPOSTA_MS) } },
    include: { campanha: true },
    orderBy: { respondeuEm: "desc" },
  });
}

const fotosDa = (campanha) => (Array.isArray(campanha?.fotos) ? campanha.fotos.filter((f) => f && f.nome && f.url) : []);

/**
 * Manda a arte de uma promocao da campanha (a cliente respondeu, a janela de 24h esta aberta).
 * nome: o nome da promocao como esta em campanha.fotos (aceita parte do nome, sem acento).
 */
async function enviarFoto(tenant, telefone, nome, { simulacao = false } = {}) {
  const envio = await envioRespondido(tenant.id, telefone);
  const fotos = fotosDa(envio?.campanha);
  if (!fotos.length) return { ok: false, error: "Nao ha fotos de promocao para esta conversa." };
  const alvo = semAcento(nome);
  const foto = fotos.find((f) => semAcento(f.nome) === alvo) || fotos.find((f) => semAcento(f.nome).includes(alvo) || alvo.includes(semAcento(f.nome)));
  if (!foto) return { ok: false, error: `Foto nao encontrada. Opcoes: ${fotos.map((f) => f.nome).join(", ")}` };
  const jaFoi = await prisma.mensagem.findFirst({
    where: { conversa: { tenantId: tenant.id, telefone: { in: variantes(telefone) }, canal: "ATENDIMENTO" }, texto: `[Foto] ${foto.nome}`, createdAt: { gt: envio.enviadoEm } },
    select: { id: true },
  });
  if (jaFoi) return { ok: true, aviso: `A foto de ${foto.nome} ja foi enviada nesta conversa; nao mande de novo.` };
  let externalId = null;
  if (!simulacao && !env.whatsappDryRun) {
    const config = await getAgenteConfig(tenant.id);
    if (config.whatsappProvider !== "meta") return { ok: false, error: "Envio de foto so no WhatsApp oficial." };
    try {
      externalId = (await sendMetaImage(config.whatsappConfig, { to: normalizePhone(telefone), link: foto.url, caption: foto.legenda || "" })).externalId;
    } catch (error) {
      return { ok: false, error: `A foto nao foi enviada (${error.message}). Descreva a promocao em texto.` };
    }
  }
  const conversa = await obterConversa(tenant.id, normalizePhone(telefone), "ATENDIMENTO");
  await registrarMensagem(conversa, { autor: "AGENTE", texto: `[Foto] ${foto.nome}`, externalId });
  return { ok: true, enviada: foto.nome, mensagem: "Foto enviada. Responda com uma frase curta, sem repetir tudo o que esta na arte." };
}

/** Contexto da campanha para a IA, quando a cliente respondeu a uma campanha nos ultimos 7 dias. */
async function contextoParaIa(tenantId, telefone) {
  const envio = await envioRespondido(tenantId, telefone);
  if (!envio) return null;
  const c = envio.campanha;
  const fotos = fotosDa(c);
  return [
    `CAMPANHA "${c.nome}": esta cliente recebeu a nossa mensagem de divulgacao e respondeu. As mensagens da campanha estao no historico (foram enviadas pela clinica).`,
    c.contexto ? `O que vale nesta campanha: ${c.contexto}` : "",
    fotos.length
      ? `Ha uma arte (foto) de cada promocao: ${fotos.map((f) => f.nome).join(", ")}. So depois de entender o que ela quer (nunca na primeira resposta dela, nunca so porque ela citou uma palavra como "corpo" ou "rosto"), quando for apresentar uma promocao que combina, mande a arte dela com enviar_foto_promocao (uma por promocao, so as que combinam com o que ela quer; no maximo 3 de uma vez) e escreva so uma frase curta junto.`
      : "",
    "Se ela disser que nao quer nada agora, que nao pensa em nenhum procedimento, que vai ver depois ou so agradecer, ENCERRE com exatamente: \"Tá bom! Obrigada pela atenção, qualquer coisa estamos à disposição 💜\" e nao ofereca mais nada (nem lista de tratamentos, nem horario). Se ela voltar a perguntar algo depois, ai sim responda.",
    "Continue a conversa a partir da resposta dela, com o mesmo tom. Procedimento que NAO esta nas promocoes (ex.: massagens, depilacao, tratamentos capilares) tem o valor normal da lista de servicos: informe esse valor na hora, dizendo que ele nao entra na promocao da Black Friday. Nunca use consultar_equipe para um preco que esta na lista de servicos. So use consultar_equipe se ela perguntar algo que nao esta aqui nem nos servicos; nunca invente desconto.",
    envio.status === "SEM_SEGUIMENTO" ? "Ela pode ter dito que nao tem interesse: se for isso, agradeca em uma frase e nao insista." : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function resultado(tenantId, campanhaId) {
  const envios = await prisma.campanhaEnvio.findMany({ where: { tenantId, campanhaId }, orderBy: { enviadoEm: "asc" } });
  const por = (f) => envios.filter(f);
  const nomes = (l) => l.map((e) => e.nome);
  return {
    total: envios.length,
    entregues: por((e) => ["delivered", "read"].includes(e.entrega)).length,
    lidas: por((e) => e.entrega === "read").length,
    aguardandoResposta: nomes(por((e) => e.status === "ENVIADO")),
    responderam: nomes(por((e) => e.status === "RESPONDEU" || e.status === "SEM_SEGUIMENTO")),
    naoQuiseram: nomes(por((e) => e.status === "SEM_SEGUIMENTO")),
    falharam: por((e) => e.status === "FALHOU").map((e) => ({ nome: e.nome, erro: e.erro })),
  };
}

module.exports = { encerrarSeNaoQuer, NAO_QUER, acharCampanha, bloqueioMeta, publico, disparar, registrarEntrega, tratarResposta, contextoParaIa, enviarFoto, envioRespondido, resultado, primeiroNome, emAndamento, soCumprimento };
