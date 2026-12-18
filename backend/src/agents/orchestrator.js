// Orquestrador dos agentes de IA no WhatsApp.
// - Numeros autorizados (aba Agentes de IA > Gestao) falam com o Agente de Gestao.
// - Demais numeros falam com o Agente de Atendimento.
// - Mensagens em sequencia sao agrupadas (debounce) antes de responder.
// - Pausa por conversa: escalonamento, ou humano mandando mensagem (sistema ou direto no WhatsApp).
const prisma = require("../lib/prisma");
const env = require("../config/env");
const events = require("../lib/events");
const { gerarResposta } = require("../lib/ai-client");
const { normalizePhone, log } = require("../lib/helpers");
const { addMinutes, todayStr } = require("../lib/time");
const { saudacaoDoHorario, outroDia, comSaudacao } = require("../lib/saudacao");
const { getAgenteConfig, obterConversa, registrarMensagem, enviarTexto, registrarStatusEnvio } = require("../services/whatsapp/whatsapp.service");
const { parseUazapi, parseMeta } = require("../services/whatsapp/providers");
const { textoDaMidia } = require("../services/whatsapp/midia.service");
const historicoCoex = require("../services/whatsapp/historico.service");
const atendimentoAgent = require("./atendimento/agent");
const gateway = require("../services/pagamentos/gateway");
const alertas = require("../services/alertas.service");
const gestaoAgent = require("./gestao/agent");
const agendamentoService = require("../services/agendamento.service");
const { BOTAO_CONFIRMAR, BOTAO_CANCELAR } = require("../services/whatsapp/templates-cliente");
const campanhas = require("../services/campanha.service");

const timers = new Map();
const running = new Set();

// ---------- pausa ----------

function pausaAtiva(conversa) {
  return conversa.status !== "ATIVO" && conversa.pausadoAte && new Date(conversa.pausadoAte) > new Date();
}

// Pausa depois da mensagem da equipe = tempo de retorno configurado (Studio Bella: 5 min, decisao do
// Iury em 10/11/2026). Quem segura a IA quando a cliente responde a equipe e o AVISO_RESPONDENDO_EQUIPE.
async function pausar(conversa, { escalonar = false, motivo = null } = {}) {
  const config = await getAgenteConfig(conversa.tenantId);
  const minutos = config.tempoRetornoMin || 15;
  const data = {
    status: escalonar ? "ESCALONADO" : "PAUSADO",
    pausadoAte: addMinutes(new Date(), minutos),
  };
  if (escalonar) Object.assign(data, { escalonamentoPendente: true, motivoEscalonamento: motivo, escalonadoEm: new Date() });
  const atualizada = await prisma.conversa.update({ where: { id: conversa.id }, data });
  events.publish(conversa.tenantId, "conversa.status", { conversaId: conversa.id, status: atualizada.status });
  return atualizada;
}

async function devolverAoAgente(conversaId) {
  const conversa = await prisma.conversa.update({
    where: { id: conversaId },
    data: { status: "ATIVO", pausadoAte: null, escalonamentoPendente: false },
  });
  events.publish(conversa.tenantId, "conversa.status", { conversaId, status: "ATIVO" });
  return conversa;
}

// Retorno automatico apos o tempo configurado (chamado pelo scheduler).
async function retomarPausasVencidas() {
  const vencidas = await prisma.conversa.findMany({ where: { status: { not: "ATIVO" }, pausadoAte: { lt: new Date() } }, select: { id: true, tenantId: true, canal: true } });
  for (const c of vencidas) {
    await prisma.conversa.update({ where: { id: c.id }, data: { status: "ATIVO", pausadoAte: null } });
    events.publish(c.tenantId, "conversa.status", { conversaId: c.id, status: "ATIVO" });
    // A cliente escreveu durante a pausa e ninguem da equipe respondeu depois: o agente responde
    // agora (antes so respondia quando chegasse outra mensagem, e a cliente ficava esperando).
    if (c.canal !== "ATENDIMENTO") continue;
    const ultima = await prisma.mensagem.findFirst({
      where: { conversaId: c.id, autor: { not: "SISTEMA" } },
      orderBy: { createdAt: "desc" },
      select: { autor: true, createdAt: true },
    });
    if (ultima?.autor === "CLIENTE" && Date.now() - ultima.createdAt.getTime() < 24 * 60 * 60 * 1000) {
      log("agentes", "retomada_com_mensagem_pendente", { conversaId: c.id });
      agendar(c.id);
    }
  }
  return vencidas.length;
}

// Humano respondeu pelo sistema (aba Atendimento).
async function enviarMensagemHumano(conversaId, texto, usuarioNome) {
  const conversa = await prisma.conversa.findUnique({ where: { id: conversaId } });
  if (!conversa) throw Object.assign(new Error("Conversa nao encontrada."), { statusCode: 404 });
  const r = await enviarTexto(conversa.tenantId, conversa.telefone, texto, { autor: "HUMANO", canal: conversa.canal });
  await pausar(conversa);
  await prisma.conversa.update({ where: { id: conversaId }, data: { escalonamentoPendente: false } });
  log("agentes", "mensagem_humano", { conversaId, usuarioNome, enviado: r.enviado });
  return r;
}

// ---------- escalonamento ----------

// Notas guardadas como mensagem SISTEMA que o agente le de outro jeito (ver historico()).
const PREFIXO_AUTOMATICA = "[WhatsApp automatico] ";
const PREFIXO_NOTA = "[Nota interna] ";

const ROTULO_CONSULTA = { duvida: "Duvida", agendamento: "Pedido de horario", atendimento_humano: "Precisa de atendimento" };

// consultar_equipe: a cliente recebe a mensagem natural escrita pelo agente ("Um minutinho, vou
// confirmar isso com a doutora."), e a pergunta vai para o numero de escalonamento. Quando a
// doutora responde citando essa mensagem, a resposta volta como nota interna e o agente segue
// a conversa (ver responderConsulta).
async function escalar(conversa, motivo, { tenant, config, simulacao = false, tipo = "atendimento_humano", mensagemCliente = null }) {
  await enviarTexto(tenant.id, conversa.telefone, mensagemCliente || config.mensagemEscalonamento, { autor: "AGENTE", simulacao });
  // Com o assistente pessoal configurado, a pergunta vai como aviso urgente para os numeros
  // dele (texto se a janela de 24h estiver aberta, template se nao). A resposta citada volta
  // por responderConsulta, porque o aviso amarra a mensagem a conversa (consultaMsgId).
  if (!simulacao && alertas.numerosDeAlerta(config).length) {
    const cliente = conversa.clienteId ? await prisma.cliente.findUnique({ where: { id: conversa.clienteId } }) : null;
    const nome = cliente?.nome || conversa.nomeContato || "Cliente";
    await pausar(conversa, { escalonar: true, motivo });
    await alertas.registrarAlerta(tenant.id, {
      tipo: "EQUIPE",
      titulo: tipo === "atendimento_humano" ? `${nome} precisa falar com a equipe` : tipo === "agendamento" ? `Pedido de horário de ${nome}` : `Dúvida de ${nome}`,
      texto: `${motivo}\nCliente: ${nome} (${conversa.telefone})\n\nResponda ESTA mensagem (segure e toque em Responder) que eu repasso para a cliente.`,
      urgente: true,
      conversaId: conversa.id,
    });
    log("agentes", "escalonado", { conversaId: conversa.id, tipo, motivo, via: "alertas" });
    return;
  }
  let consultaMsgId = null;
  const destino = normalizePhone(config.numeroEscalonamento);
  const mesmoNumero = destino && [...variantesTelefone(destino)].some((v) => variantesTelefone(config.whatsappNumero).has(v));
  if (destino && mesmoNumero) log("agentes", "escalonamento_para_o_proprio_numero", { tenantId: tenant.id });
  if (destino && !mesmoNumero && !simulacao) {
    const cliente = conversa.clienteId ? await prisma.cliente.findUnique({ where: { id: conversa.clienteId } }) : null;
    const nome = cliente?.nome || conversa.nomeContato || "Cliente";
    const r = await enviarTexto(
      tenant.id,
      destino,
      `${ROTULO_CONSULTA[tipo] || "Atendimento"} de ${nome} (${conversa.telefone}):\n${motivo}\n\nResponda ESTA mensagem (segure e toque em Responder) que eu repasso para a cliente. Ou fale com ela direto pela aba Atendimento.`,
      { autor: "SISTEMA", registrar: false }
    );
    consultaMsgId = r.externalId || null;
  }
  await pausar(conversa, { escalonar: true, motivo });
  if (consultaMsgId) await prisma.conversa.update({ where: { id: conversa.id }, data: { consultaMsgId } });
  log("agentes", "escalonado", { conversaId: conversa.id, tipo, motivo });
}

// Resposta da equipe vinda do numero de escalonamento. Casa pela mensagem citada; sem citacao,
// so se houver uma unica pergunta pendente. Devolve null quando a mensagem nao e resposta.
async function responderConsulta(tenant, config, evento) {
  const destino = normalizePhone(config.numeroEscalonamento);
  const doEscalonamento =
    (destino && [...variantesTelefone(evento.contato)].some((v) => variantesTelefone(destino).has(v))) || alertas.ehNumeroDeAlerta(config, evento.contato);
  if (!doEscalonamento) return null;
  const pendentes = await prisma.conversa.findMany({
    where: { tenantId: tenant.id, canal: "ATENDIMENTO", escalonamentoPendente: true },
    orderBy: { escalonadoEm: "desc" },
  });
  if (pendentes.length === 0) return null;
  if (evento.media && !evento.text) evento.text = await textoDaMidia(config, evento);
  if (!evento.text) return null;
  let alvo = evento.quotedId ? pendentes.find((c) => c.consultaMsgId && c.consultaMsgId === evento.quotedId) : null;
  if (!alvo && pendentes.length === 1) alvo = pendentes[0];
  if (!alvo) {
    await enviarTexto(tenant.id, evento.contato, "Tem mais de uma pergunta esperando resposta. Responda segurando a mensagem da pergunta e tocando em Responder, para eu saber de qual cliente e.", {
      autor: "SISTEMA",
      registrar: false,
    });
    return { ignorado: "consulta_ambigua" };
  }
  await registrarMensagem(alvo, { autor: "SISTEMA", texto: `${PREFIXO_NOTA}Resposta da equipe: ${evento.text}` });
  await prisma.conversa.update({ where: { id: alvo.id }, data: { escalonamentoPendente: false, consultaMsgId: null } });
  await devolverAoAgente(alvo.id);
  log("agentes", "consulta_respondida", { conversaId: alvo.id });
  processarConversa(alvo.id).catch(() => {});
  return { consultaRespondida: alvo.id };
}

// ---------- processamento ----------

// O WhatsApp nao entende markdown: [texto](url) aparece quebrado e **negrito** mostra os asteriscos.
// Converte aqui, sem depender de o modelo obedecer a instrucao do prompt.
function formatoWhatsApp(texto) {
  return String(texto || "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, rotulo, url) => (rotulo.trim() === url ? url : `${rotulo.trim()}: ${url}`))
    .replace(/\*\*([^*\n]+)\*\*/g, "*$1*")
    .replace(/^#{1,6}\s+/gm, "");
}

// No maximo 4 mensagens no WhatsApp. O que passa disso vai junto na ultima: cortar fazia
// sumir o fim da resposta (inclusive o link do site que o sistema acrescenta no final).
function quebrarMensagem(texto) {
  const partes = formatoWhatsApp(texto)
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return partes.length <= 4 ? partes : [...partes.slice(0, 3), partes.slice(3).join("\n\n")];
}

// Frases de encerramento prontas que o modelo insiste em usar mesmo proibidas no prompt
// (teste de 15/10/2026). A frase inteira sai; se sobrar nada, nada e enviado.
const FRASES_PRONTAS = [
  /se precisar de (mais )?(alguma coisa|algo|mais alguma|ajuda|outra)/i,
  /(estou|fico|sigo|estamos|ficamos) (a|à) (sua )?disposi/i,
  /(é|e) s(ó|o) (me )?(chamar|avisar|falar|mandar mensagem)/i,
  /tenha um (ótimo|otimo|excelente|bom|lindo) (dia|tarde|fim)/i,
  /fico (muito )?feliz em (te )?ajudar/i,
  /ser(á|a) um prazer (te )?(atender|receber)/i,
  /qualquer (d(ú|u)vida|coisa),? (é|e) s(ó|o)/i,
  /posso (te )?ajudar (em|com) (mais )?(alguma|algo|outra)/i,
  /(consta|esta|está|aparece|cadastrad[oa]) no sistema/i,
];

// Encerramento pedido pela Dra. Barbara para quem nao quer nada na campanha (02/12/2026): fica.
const FRASES_PERMITIDAS = [/obrigad[ao] pela aten[cç][aã]o/i];

// "ok", "obrigada", "blz", "👍": reconhecimento que nao pede resposta (sem "sim", que pode responder pergunta).
const semAcentoLower = (t) => String(t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[!?.,;:…~*()"'-]+/g, " ").replace(/\s+/g, " ").trim();
const RECONHECIMENTO = /^(?:\s*(?:ok+|okay|oks|blz|beleza|certo|certinho|combinado|fechado|entendi|entendido|perfeito|show|valeu|obrigad[ao]s?|obg|muito|brigad[ao]|agradeco|gracas|massa|joia|otimo|legal|ta bom|ta|tudo bem|tudo certo|[\p{Extended_Pictographic}️‍]+)\s*)+$/iu;

function limparFrasesProntas(texto, { maxEmojis = 1 } = {}) {
  let emojis = 0;
  // "Aqui e a Helena, assistente virtual do Studio X" -> "Aqui e a Helena, do Studio X"
  const paragrafos = String(texto || "")
    .replace(/,\s*(sua |a |uma )?assistente virtual (d[oa]s?) /gi, ", $2 ")
    .split(/\n{2,}/)
    .map((par) =>
      par
        .split("\n")
        .map((linha) =>
          linha
            .split(/(?<=[.!?])\s+/)
            .filter((frase) => FRASES_PERMITIDAS.some((re) => re.test(frase)) || !FRASES_PRONTAS.some((re) => re.test(frase)))
            .join(" ")
        )
        .filter((linha) => linha.trim())
        .join("\n")
    )
    .filter((par) => par.trim());
  // no maximo 1 emoji por resposta (2 no atendimento consultivo, que espelha os emojis da cliente)
  return paragrafos
    .join("\n\n")
    .replace(/\p{Extended_Pictographic}\uFE0F?/gu, (e) => (++emojis > maxEmojis ? "" : e))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/ {2,}/g, " ")
    .trim();
}

// Mais de 12h sem mensagem: o que vem antes e outro atendimento. Sem a marca, um "bom dia" da Mariana
// em 09/11 fez a IA retomar o design de sobrancelha que ela tinha pedido em 20/10.
const INTERVALO_NOVO_ATENDIMENTO_MS = 12 * 60 * 60 * 1000;

async function historico(conversaId) {
  const msgs = (await prisma.mensagem.findMany({ where: { conversaId }, orderBy: { createdAt: "desc" }, take: env.agentHistoryLimit })).reverse();
  const saida = [];
  msgs.forEach((m, i) => {
    const anterior = msgs[i - 1];
    if (anterior && new Date(m.createdAt) - new Date(anterior.createdAt) > INTERVALO_NOVO_ATENDIMENTO_MS) {
      const dias = Math.max(1, Math.round((Date.now() - new Date(anterior.createdAt)) / 86400000));
      saida.push({ role: "system", content: `--- As mensagens acima sao de um atendimento anterior (cerca de ${dias} dia(s) atras): assunto antigo. Nao retome servico, data ou pedido de la sem a cliente falar de novo. ---` });
    }
    saida.push(mensagemDoHistorico(m));
  });
  return saida;
}

// Cliente comecando o atendimento agora: nada da equipe/IA nas ultimas 12h e nenhuma mensagem dela
// esperando resposta ha mais de 30 min (essa ja era conversa em andamento).
async function inicioDeAtendimento(conversaId) {
  const ultima = await prisma.mensagem.findFirst({ where: { conversaId, autor: { not: "CLIENTE" } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  if (ultima && Date.now() - new Date(ultima.createdAt) < INTERVALO_NOVO_ATENDIMENTO_MS) return false;
  const esperando = await prisma.mensagem.count({
    where: { conversaId, autor: "CLIENTE", createdAt: { ...(ultima ? { gt: ultima.createdAt } : {}), lt: new Date(Date.now() - 30 * 60000) } },
  });
  return esperando === 0;
}

function mensagemDoHistorico(m) {
  const texto = String(m.texto || "");
  if (m.autor === "SISTEMA" && texto.startsWith(PREFIXO_NOTA)) {
    return { role: "system", content: `Nota interna (a cliente NAO viu; repasse com suas palavras): ${texto.slice(PREFIXO_NOTA.length)}` };
  }
  if (m.autor === "SISTEMA" && texto.startsWith(PREFIXO_AUTOMATICA)) {
    return { role: "system", content: `Mensagem automatica do WhatsApp do estabelecimento, ja recebida pela cliente (nao repita o conteudo): ${texto.slice(PREFIXO_AUTOMATICA.length)}` };
  }
  return {
    role: m.autor === "CLIENTE" ? "user" : "assistant",
    content: m.autor === "HUMANO" ? `[Atendente humano]: ${texto}` : m.autor === "SISTEMA" ? `[Mensagem automatica do sistema]: ${texto}` : texto,
  };
}

// Celular brasileiro chega com ou sem o 9 depois do DDD (55 + DDD + 9 + 8 digitos).
function variantesTelefone(telefone) {
  const d = normalizePhone(telefone);
  const v = new Set([d]);
  if (/^55\d{2}9\d{8}$/.test(d)) v.add(d.slice(0, 4) + d.slice(5));
  if (/^55\d{2}\d{8}$/.test(d)) v.add(d.slice(0, 4) + "9" + d.slice(4));
  return v;
}

function liberadoNoModoTeste(config, telefone) {
  const lista = config.numerosTesteIa || [];
  if (lista.length === 0) return true;
  const alvo = variantesTelefone(telefone);
  return lista.some((n) => [...variantesTelefone(n)].some((x) => alvo.has(x)));
}

// Ultimo mes citado nas mensagens recentes (cliente ou equipe), para "dia 23" sem mes nao virar o mes atual.
const MESES = ["janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
async function mesCitadoNaConversa(conversaId) {
  const msgs = await prisma.mensagem.findMany({
    where: { conversaId, autor: { in: ["CLIENTE", "HUMANO"] } },
    orderBy: { createdAt: "desc" },
    take: 40,
    select: { texto: true },
  });
  for (const m of msgs) {
    const t = String(m.texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    let ultimo = null;
    let pos = -1;
    for (const mes of MESES) {
      const i = t.lastIndexOf(mes);
      if (i > pos) [ultimo, pos] = [mes, i];
    }
    if (ultimo) return ultimo === "marco" ? "marco (03)" : `${ultimo} (${String(MESES.indexOf(ultimo) + 1).padStart(2, "0")})`;
  }
  return null;
}

// Mensagens da equipe nas ultimas 48h desta conversa (valores, combinados), em ordem.
async function falasDaEquipe(conversaId) {
  const msgs = await prisma.mensagem.findMany({
    where: { conversaId, autor: "HUMANO", createdAt: { gte: new Date(Date.now() - 48 * 60 * 60 * 1000) } },
    orderBy: { createdAt: "desc" },
    take: 15,
    select: { texto: true },
  });
  return msgs.reverse().map((m) => String(m.texto || "").replace(/\s+/g, " ").trim()).filter(Boolean);
}

const AFIRMA_AGENDOU = /\b(agendei|reservei|marquei|remarquei|j[aá] (agendei|marquei|reservei)|deixei (agendad|marcad|reservad))/i;
const AVISO_AFIRMOU_SEM_AGENDAR =
  "ATENCAO (interno): sua resposta dizia que voce agendou/reservou/marcou, mas nenhuma ferramenta de agendamento foi executada com sucesso nesta resposta: NADA foi registrado na agenda. Se ja tem servico, profissional, data, hora e nome, chame `criar_agendamento` agora. Se falta algo, pergunte. Se o agendamento ja existia antes (confira com `meus_agendamentos`), diga isso sem criar outro. Nunca diga que agendou sem a ferramenta confirmar (ok: true).";

// A cliente esta respondendo a equipe (a ultima fala antes das mensagens dela e de um humano, nas
// ultimas 3h). So a regra no prompt nao segurou: no caso Duda (10/11/2026) a IA pegou "Ana Luisa
// Torres +55..." (resposta a Dra) como nome da cliente e voltou a oferecer horarios ja tratados.
const AVISO_RESPONDENDO_EQUIPE =
  "ATENCAO (interno): a ultima mensagem antes da cliente foi da EQUIPE ([Atendente humano]). A cliente esta respondendo a equipe, que esta cuidando deste atendimento. NAO responda perguntas antigas, NAO ofereca horarios, NAO cadastre nome e NAO repita informacoes. Responda so com uma frase curta e simpatica dizendo que a equipe ja continua com ela por aqui. Excecao: pergunta nova e simples dela (endereco, horario de funcionamento) voce responde em uma frase.";

async function respondendoEquipe(conversaId) {
  const ultimas = await prisma.mensagem.findMany({
    where: { conversaId, autor: { not: "SISTEMA" } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { autor: true, createdAt: true },
  });
  const anterior = ultimas.find((m) => m.autor !== "CLIENTE");
  return anterior?.autor === "HUMANO" && Date.now() - new Date(anterior.createdAt).getTime() < 3 * 60 * 60 * 1000;
}

function afirmouSemAgendar(r) {
  if (!AFIRMA_AGENDOU.test(String(r?.text || ""))) return false;
  return !(r.usedTools || []).some((t) => t.ok && ["criar_agendamento", "reagendar_agendamento"].includes(t.name));
}

// Atendimento acolhedor (AgenteConfig.atendimentoAcolhedor, pedido da Dra. Barbara em 16/11/2026).
// So o prompt nao segurou: o gpt-4.1-mini oferecia horarios em vez do link quando a cliente dizia
// "quero agendar" e repetia "Ana, ..." em quase toda resposta.
const QUER_AGENDAR = /\b(quer[oi]a?|gostaria(\s+de)?|desejo|preciso|vou|posso|podemos|vamos|bora|consigo)\s+(\w+\s+)?(agendar|marcar|reservar)\b|\b(agendar|marcar)\s+sim\b/i;
const SIM_CURTO = /^\s*(sim|quero|quero sim|pode ser|pode|claro|bora|vamos|ok|isso)\s*[!.]*\s*$/i;
const AVISO_MANDAR_LINK = (link) =>
  `ATENCAO (interno): a cliente disse que quer agendar. Mande o link do site de agendamento NESTA resposta, para ela escolher o melhor dia e horario: ${link} . Se ela pediu dia ou horario especifico, pode mostrar os horarios tambem, mas com o link junto.`;

async function querAgendarAgora(conversaId, textoDaCliente) {
  if (QUER_AGENDAR.test(textoDaCliente)) return true;
  // "sim"/"quero" curto so conta se a ultima fala do atendimento era sobre agendar ou horarios
  if (!SIM_CURTO.test(textoDaCliente.split("\n").pop() || "")) return false;
  const ultima = await prisma.mensagem.findFirst({ where: { conversaId, autor: { in: ["AGENTE", "HUMANO"] } }, orderBy: { createdAt: "desc" }, select: { texto: true } });
  return /agend|marcar|hor[aá]rio/i.test(ultima?.texto || "");
}

// Tira o vocativo com o nome da cliente ("Ana, temos..." / "..., Ana.") quando ele ja apareceu em uma
// das duas ultimas respostas do atendimento. Sem cadastro, usa o nome do "Prazer, Ana!" da conversa.
async function espacarNome(texto, conversaId, nomeCompleto) {
  const anteriores = await prisma.mensagem.findMany({ where: { conversaId, autor: "AGENTE" }, orderBy: { createdAt: "desc" }, take: 6, select: { texto: true } });
  const doPrazer = anteriores.map((m) => /\b[Pp]razer,\s+(\p{Lu}\p{L}+)/u.exec(m.texto || "")?.[1]).find(Boolean);
  const nome = String(nomeCompleto || doPrazer || "").trim().split(/\s+/)[0];
  if (!nome || nome.length < 2) return texto;
  const esc = nome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const temNome = new RegExp(`(^|[^\\p{L}])${esc}(?![\\p{L}])`, "iu");
  if (!temNome.test(texto)) return texto;
  if (!anteriores.slice(0, 2).some((m) => temNome.test(m.texto || ""))) return texto;
  return texto
    .replace(new RegExp(`(^|[.!?]\\s+|\\n)${esc},\\s*(\\p{L})`, "giu"), (_, ini, letra) => ini + letra.toUpperCase())
    .replace(new RegExp(`,\\s*${esc}(?=\\s*[.!?])`, "giu"), "");
}

const AFIRMA_ENVIOU = /\b(enviei|mandei|foram (enviad|mandad|disparad)|foi (enviad|mandad|disparad)|(mensage(m|ns)|confirma[cç](ao|ão|oes|ões)) (j[aá] )?(enviad|mandad|disparad))/i;
const AVISO_AFIRMOU_ENVIO =
  "ATENCAO (interno): sua resposta dizia que mensagens foram enviadas, mas `enviar_confirmacao_clientes` (ou `disparar_campanha`, para divulgacao) NAO foi executada com sucesso nesta resposta: NADA foi enviado para as clientes. Se o pedido ja esta confirmado, chame `enviar_confirmacao_clientes` com confirmado=true agora e responda com a lista de enviados que ela devolver. Se falta confirmar, mostre a previa e pergunte. Nunca diga que enviou sem a ferramenta retornar ok.";

function afirmouEnviarSemFerramenta(r) {
  if (!AFIRMA_ENVIOU.test(String(r?.text || ""))) return false;
  return !(r.usedTools || []).some((t) => t.ok && ["enviar_confirmacao_clientes", "disparar_campanha", "resultado_campanha"].includes(t.name));
}

async function processarConversa(conversaId, { simulacao = false } = {}) {
  if (running.has(conversaId)) {
    agendar(conversaId, { simulacao });
    return null;
  }
  running.add(conversaId);
  try {
    const conversa = await prisma.conversa.findUnique({ where: { id: conversaId }, include: { tenant: true } });
    if (!conversa) return null;
    const tenant = conversa.tenant;
    const config = await getAgenteConfig(tenant.id);
    const enviarOpts = { autor: "AGENTE", canal: conversa.canal, simulacao };

    if (conversa.canal === "ATENDIMENTO") {
      if (!config.atendimentoAtivo) return null;
      if (!simulacao && !liberadoNoModoTeste(config, conversa.telefone)) {
        log("agentes", "fora_do_modo_teste", { conversaId });
        return null;
      }
      if (pausaAtiva(conversa)) {
        log("agentes", "conversa_pausada", { conversaId });
        return null;
      }
      if (conversa.status !== "ATIVO") await devolverAoAgente(conversaId);

      // Sem Mercado Pago o cliente nao conclui agendamento (nem pelo site): o agente leva o pedido
      // para a equipe em vez de mandar link. O link so vai quando faz sentido e uma vez so (o
      // "link forcado" em toda resposta foi retirado a pedido do estabelecimento, 16/10/2026).
      const linkSite = `${env.publicAppUrl}/s/${tenant.slug}`;
      const pagamentoDisponivel = gateway.modo(tenant) !== "desconectado";
      const linkJaEnviado = Boolean(
        await prisma.mensagem.findFirst({ where: { conversaId, autor: { not: "CLIENTE" }, texto: { contains: linkSite } }, select: { id: true } })
      );
      const ultimaDaCliente = await prisma.mensagem.findFirst({ where: { conversaId, autor: "CLIENTE" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });

      const falas = await falasDaEquipe(conversaId);
      // Equipe ja falou valores nesta conversa: a lista de servicos vai sem preco para a IA nao
      // repetir o da lista por cima do que a doutora passou (so a regra no prompt nao segurou).
      const equipePassouValores = falas.some((t) => /\$|\breais\b|\br\s?\d/i.test(t));
      // Mensagens da cliente ainda sem resposta: consultar_horarios tira dali o horario pedido quando
      // a IA esquece de passar hora_desejada (caso Ana Luiza, 10/11/2026: "dia 22 as 15h30").
      const ultimaFala = await prisma.mensagem.findFirst({ where: { conversaId, autor: { not: "CLIENTE" } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
      const pendentesDaCliente = await prisma.mensagem.findMany({
        where: { conversaId, autor: "CLIENTE", ...(ultimaFala ? { createdAt: { gt: ultimaFala.createdAt } } : {}) },
        orderBy: { createdAt: "asc" },
        select: { texto: true, createdAt: true },
      });
      // So "ok"/"obrigada" depois que a equipe falou ou a IA avisou que a equipe continua: nao responde
      // ("Imagina!" na Josefa, 18/12/2026, pedido do Joao). Nao vale para "sim" (pode ser resposta a pergunta).
      if (config.atendimentoAcolhedor && pendentesDaCliente.length && RECONHECIMENTO.test(semAcentoLower(pendentesDaCliente.map((m) => m.texto).join(" ")))) {
        const ultimaDaCasa = await prisma.mensagem.findFirst({ where: { conversaId, autor: { not: "CLIENTE" } }, orderBy: { createdAt: "desc" }, select: { autor: true, texto: true } });
        if (ultimaDaCasa && (ultimaDaCasa.autor === "HUMANO" || (ultimaDaCasa.autor === "AGENTE" && /equipe j[aá] continua|vou confirmar (isso )?com/i.test(ultimaDaCasa.texto || "")))) {
          log("agentes", "reconhecimento_sem_resposta", { conversaId });
          return { ignorada: "reconhecimento" };
        }
      }
      // Resposta num dia diferente da ultima mensagem da conversa: comeca com "Oi, bom dia" (pedido da
      // Dra. Barbara, 04/12/2026). Sem fala anterior, vale o dia da primeira mensagem dela ainda sem resposta.
      const saudar = outroDia(ultimaFala?.createdAt || pendentesDaCliente[0]?.createdAt, tenant.timezone);
      const saudacao = saudar ? saudacaoDoHorario(tenant.timezone) : null;
      const ctx = {
        tenant,
        config,
        telefone: conversa.telefone,
        cliente: null,
        escalonamento: null,
        pagamentoDisponivel,
        equipePassouValores,
        simulacao,
        textoDaCliente: pendentesDaCliente.map((m) => m.texto).join("\n"),
      };
      ctx.cliente = conversa.clienteId ? await prisma.cliente.findUnique({ where: { id: conversa.clienteId } }) : null;
      const systemPrompt = atendimentoAgent.buildSystemPrompt({
        tenant,
        config,
        cliente: ctx.cliente,
        pagamentoDisponivel,
        linkJaEnviado,
        mesCitado: await mesCitadoNaConversa(conversaId),
        falasDaEquipe: falas,
        inicioDeAtendimento: await inicioDeAtendimento(conversaId),
        soCumprimentou: campanhas.soCumprimento(ctx.textoDaCliente),
        // datas que a cliente escreveu nas ultimas 12h, com o dia da semana calculado (o calendario cobre so 14 dias)
        textoRecenteDaCliente: (
          await prisma.mensagem.findMany({
            where: { conversaId, autor: "CLIENTE", createdAt: { gt: new Date(Date.now() - INTERVALO_NOVO_ATENDIMENTO_MS) } },
            orderBy: { createdAt: "desc" },
            take: 20,
            select: { texto: true },
          })
        )
          .map((m) => m.texto)
          .join("\n"),
        funcionamento: await prisma.horarioFuncionamento.findMany({ where: { tenantId: tenant.id } }),
        diasFechados: (await prisma.diaFechado.findMany({ where: { tenantId: tenant.id, data: { gte: todayStr(tenant.timezone) } }, select: { data: true } })).map((d) => d.data),
      });
      const history = await historico(conversaId);
      // Com horario ja marcado, o "sim" dela costuma ser sobre ele (Maria, 10/11/2026: equipe perguntou
      // "sexta dia 13?", ela disse "sim" e ja estava marcada): a IA diz que ela ja esta marcada.
      let avisoEquipe = [];
      if (await respondendoEquipe(conversaId)) {
        const clienteId = conversa.clienteId || ctx.cliente?.id;
        const marcados = clienteId
          ? await prisma.agendamento.findMany({
              where: { tenantId: tenant.id, clienteId, status: { in: ["CONFIRMADO", "AGUARDANDO_PAGAMENTO"] }, inicio: { gte: new Date() } },
              include: agendamentoService.INCLUDE_COMPLETO,
              orderBy: { inicio: "asc" },
              take: 3,
            })
          : [];
        const lista = marcados
          .map((a) => agendamentoService.serializar(a, tenant))
          .map((a) => `${a.data.slice(8, 10)}/${a.data.slice(5, 7)} as ${a.hora}, ${a.servicos.map((s) => s.nome).join(" + ")} com ${a.profissional?.nome}`);
        const extra = lista.length
          ? ` Ela JA TEM horario marcado: ${lista.join("; ")}. Se a mensagem dela e sobre isso (ex.: "sim", o dia), diga em uma frase que ela ja esta marcada (dia, hora e servico), sem oferecer horarios.`
          : "";
        avisoEquipe = [{ role: "system", content: AVISO_RESPONDENDO_EQUIPE + extra }];
      }
      if (avisoEquipe.length) log("agentes", "cliente_respondendo_equipe", { conversaId });
      const mandarLink =
        config.atendimentoAcolhedor &&
        (pagamentoDisponivel || tenant.pagarNoLocalAtivo) &&
        !linkJaEnviado &&
        !avisoEquipe.length &&
        (await querAgendarAgora(conversaId, ctx.textoDaCliente));
      const avisoLink = mandarLink ? [{ role: "system", content: AVISO_MANDAR_LINK(linkSite) }] : [];
      // Cliente respondeu a uma campanha de divulgacao: a IA continua a conversa da oferta.
      const textoCampanha = await campanhas.contextoParaIa(tenant.id, conversa.telefone);
      if (textoCampanha) avisoLink.unshift({ role: "system", content: textoCampanha });
      if (saudacao) avisoLink.push({ role: "system", content: `A ultima mensagem desta conversa foi em outro dia. Comece a resposta com "Oi, ${saudacao}!" e siga normalmente.` });
      const gerar = (extra = []) =>
        gerarResposta({
          systemPrompt,
          history: [...history, ...avisoEquipe, ...avisoLink, ...extra],
          tools: atendimentoAgent.buildTools(ctx),
          shouldStop: () => Boolean(ctx.escalonamento),
          apiKey: config.openaiApiKey,
          model: config.openaiModel,
        });
      let r = await gerar();
      // "Agendei o buco as 12h" sem ter chamado criar_agendamento (Studio Bella, 06/11/2026: a
      // cliente saiu achando que estava marcada e nada existia na agenda). Refaz uma vez; se
      // insistir, leva o pedido para a equipe em vez de mandar a confirmacao falsa.
      // Falar de um agendamento criado antes ("sim, marquei") tambem cai aqui: o aviso manda conferir
      // com meus_agendamentos, e recriar o mesmo horario daria conflito, entao nao duplica.
      if (afirmouSemAgendar(r) && !ctx.escalonamento) {
        log("agentes", "afirmou_agendar_sem_ferramenta", { conversaId, texto: String(r.text).slice(0, 200) });
        r = await gerar([{ role: "system", content: AVISO_AFIRMOU_SEM_AGENDAR }]);
        if (afirmouSemAgendar(r) && !ctx.escalonamento) {
          ctx.escalonamento = { tipo: "agendamento", motivo: "A IA tentou confirmar um agendamento sem registrar no sistema. Confira a conversa e marque pela agenda.", mensagemCliente: "Um minutinho, vou confirmar esse horario com a equipe." };
        }
      }
      if (ctx.cliente && !conversa.clienteId) await prisma.conversa.update({ where: { id: conversaId }, data: { clienteId: ctx.cliente.id } });

      // A cliente mandou outra mensagem enquanto a resposta era gerada: essa resposta ja nasceu
      // velha (ex.: "De nada, tenha um otimo dia" depois de ela perguntar outra coisa). Descarta e
      // responde tudo junto na proxima rodada. So nao descarta se uma ferramenta ja mudou algo.
      const mudouAlgo = (r.usedTools || []).some((t) => t.ok && ["criar_agendamento", "cancelar_agendamento", "reagendar_agendamento", "enviar_foto_promocao"].includes(t.name));
      if (!simulacao && !mudouAlgo && !ctx.escalonamento && ultimaDaCliente) {
        const nova = await prisma.mensagem.findFirst({ where: { conversaId, autor: "CLIENTE", createdAt: { gt: ultimaDaCliente.createdAt } }, select: { id: true } });
        if (nova) {
          log("agentes", "resposta_descartada_nova_mensagem", { conversaId });
          agendar(conversaId);
          return { descartada: true };
        }
      }
      if (ctx.escalonamento) {
        await escalar(conversa, ctx.escalonamento.motivo, { tenant, config, simulacao, tipo: ctx.escalonamento.tipo, mensagemCliente: ctx.escalonamento.mensagemCliente });
        return { escalonado: true, motivo: ctx.escalonamento.motivo, usedTools: r.usedTools };
      }
      let texto = limparFrasesProntas(r.text, { maxEmojis: config.atendimentoAcolhedor ? 2 : 1 });
      if (saudacao) texto = comSaudacao(texto, saudacao);
      if (config.atendimentoAcolhedor) {
        texto = await espacarNome(texto, conversaId, ctx.cliente?.nome);
        // a IA ignorou o aviso: o link vai no fim (criar_agendamento ok ja mandou o link de pagamento)
        const criou = (r.usedTools || []).some((t) => t.ok && t.name === "criar_agendamento");
        if (mandarLink && !criou && !texto.includes(linkSite)) {
          log("agentes", "link_acrescentado", { conversaId });
          texto = `${texto}\n\nSe preferir, você pode escolher o melhor dia e horário direto pelo nosso site: ${linkSite}`;
        }
      }
      for (const parte of quebrarMensagem(texto)) await enviarTexto(tenant.id, conversa.telefone, parte, enviarOpts);
      return { texto, usedTools: r.usedTools };
    }

    // GESTAO (numeros autorizados) e assistente pessoal (numeros que recebem os avisos).
    // O assistente consulta todos os modulos; alterar dados so com permissao no Agente de Gestao.
    const assistente = alertas.ehNumeroDeAlerta(config, conversa.telefone);
    if (!config.gestaoAtivo && !assistente) return null;
    const cadastrado = await prisma.numeroAutorizado.findUnique({ where: { tenantId_telefone: { tenantId: tenant.id, telefone: conversa.telefone } } });
    let autorizado = config.gestaoAtivo && cadastrado?.ativo ? cadastrado : null;
    if (assistente) {
      const alterar = autorizado && Array.isArray(autorizado.permissoes?.alterar) ? autorizado.permissoes.alterar : [];
      autorizado = { ...(autorizado || {}), nome: autorizado?.nome || "equipe", telefone: conversa.telefone, permissoes: { consultar: [...gestaoAgent.MODULOS], alterar } };
    }
    if (!autorizado) return null;
    const historicoGestao = await historico(conversaId);
    // ultima fala da pessoa: o encaixe so sai quando ela respondeu sim ao resumo (ver criar_agendamento)
    const ultimaFala = [...historicoGestao].reverse().find((m) => m.role === "user")?.content || "";
    const ctx = { tenant, autorizado, ultimaFala };
    const tools = gestaoAgent.buildTools(ctx);
    const gerarGestao = (extra = []) =>
      gerarResposta({
        systemPrompt: gestaoAgent.buildSystemPrompt({ tenant, autorizado, ferramentas: tools.map((t) => t.name), assistente }),
        history: [...historicoGestao, ...extra],
        tools,
        apiKey: config.openaiApiKey,
        model: config.openaiModel,
      });
    let r = await gerarGestao();
    // "As mensagens foram enviadas" sem ferramenta nenhuma de envio (Dra. Barbara, 17 e 19/11/2026:
    // pediu confirmacao para as clientes duas vezes e nada saiu). Refaz; insistindo, admite que nao enviou.
    if (afirmouEnviarSemFerramenta(r)) {
      log("agentes", "gestao_afirmou_envio_sem_ferramenta", { conversaId, texto: String(r.text).slice(0, 200) });
      r = await gerarGestao([{ role: "system", content: AVISO_AFIRMOU_ENVIO }]);
      if (afirmouEnviarSemFerramenta(r)) r = { ...r, text: "Desculpe, nenhuma mensagem foi enviada para as clientes. Me peça de novo dizendo o dia (ex.: \"mande confirmação para os agendamentos de amanhã\") que eu envio." };
    }
    const textoGestao = limparFrasesProntas(r.text);
    for (const parte of quebrarMensagem(textoGestao)) await enviarTexto(tenant.id, conversa.telefone, parte, enviarOpts);
    return { texto: textoGestao, usedTools: r.usedTools };
  } catch (error) {
    log("agentes", "erro_processamento", { conversaId, erro: error.message });
    if (simulacao) throw error;
    return null;
  } finally {
    running.delete(conversaId);
  }
}

function agendar(conversaId, opts = {}) {
  clearTimeout(timers.get(conversaId));
  timers.set(
    conversaId,
    setTimeout(() => {
      timers.delete(conversaId);
      processarConversa(conversaId, opts).catch(() => {});
    }, env.agentBufferSeconds * 1000)
  );
}

// ---------- entrada (webhook) ----------

async function mensagemPropria(conversa, evento) {
  if (evento.messageId) {
    const porId = await prisma.mensagem.findFirst({ where: { externalId: evento.messageId, conversaId: conversa.id } });
    if (porId) return true;
  }
  // provedores podem devolver id diferente no eco: compara texto recente enviado pelo sistema/agente
  const recente = await prisma.mensagem.findFirst({
    where: { conversaId: conversa.id, autor: { in: ["AGENTE", "SISTEMA", "HUMANO"] }, texto: evento.text, createdAt: { gt: new Date(Date.now() - 5 * 60000) } },
  });
  return Boolean(recente);
}

// Saudacao e mensagem de ausencia do WhatsApp Business saem do celular sozinhas, segundos depois da
// mensagem da cliente, e chegavam como "humano respondeu": pausavam a IA e a cliente ficava sem
// resposta (teste de 15/10/2026). Automatica = ate 15s depois da cliente, ou ate 2 min se o mesmo
// texto ja saiu do celular em outra conversa.
// 26/10/2026: depois da VPS voltar, a Datafy entregou a mensagem da cliente e a de ausencia no
// mesmo segundo; a de ausencia foi processada antes de a da cliente ser gravada, virou "humano" e
// pausou a IA. Por isso: (1) texto ja reconhecido como automatico vale sempre; (2) sem mensagem
// recente da cliente, espera ate 5s por ela antes de decidir.
async function ehMensagemAutomaticaDoCelular(conversa, texto) {
  // Saudacao e ausencia do WhatsApp Business sao textos longos e prontos. Resposta curta e humana
  // ("Marcado", "Ta bom") tambem sai rapido e se repete, e era confundida com automatica.
  if (String(texto || "").trim().length < 60) return false;
  const jaConhecida = await prisma.mensagem.findFirst({
    where: { conversa: { tenantId: conversa.tenantId }, autor: "SISTEMA", texto: `${PREFIXO_AUTOMATICA}${texto}` },
    select: { id: true },
  });
  if (jaConhecida) return true;
  // Equipe ja conversando nesta conversa: e a Dra digitando, nao saudacao/ausencia do WhatsApp
  // Business. "Oi Duda O sistema errou..." saiu 1s depois da cliente e virou automatica (10/11/2026).
  const equipeRecente = await prisma.mensagem.findFirst({
    where: { conversaId: conversa.id, autor: "HUMANO", createdAt: { gt: new Date(Date.now() - 2 * 60 * 60 * 1000) } },
    select: { id: true },
  });
  if (equipeRecente) return false;

  const segundosDesdeACliente = async () => {
    const ultima = await prisma.mensagem.findFirst({ where: { conversaId: conversa.id, autor: "CLIENTE" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
    return ultima ? (Date.now() - new Date(ultima.createdAt).getTime()) / 1000 : Infinity;
  };
  let segundos = await segundosDesdeACliente();
  for (let i = 0; i < 5 && segundos > 120; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    segundos = await segundosDesdeACliente();
  }
  if (segundos <= 15) return true;
  if (segundos > 120) return false;
  const repetida = await prisma.mensagem.findFirst({
    where: {
      conversa: { tenantId: conversa.tenantId },
      conversaId: { not: conversa.id },
      autor: { in: ["HUMANO", "SISTEMA"] },
      texto: { in: [texto, `${PREFIXO_AUTOMATICA}${texto}`] },
    },
    select: { id: true },
  });
  return Boolean(repetida);
}

async function processarEvento(tenant, config, evento) {
  if (evento.isGroup || !evento.contato) return { ignorado: "grupo_ou_sem_contato" };
  const contato = normalizePhone(evento.contato);

  if (!evento.fromMe) {
    // "Ver alertas" (botao do template) ou "alertas": resumo e avisos pendentes
    const pedido = await alertas.tratarPedidoDeAlertas(tenant, config, { ...evento, contato });
    if (pedido) return pedido;
    // Resposta da doutora/equipe a uma pergunta do agente (consultar_equipe)
    const consulta = await responderConsulta(tenant, config, evento);
    if (consulta) return consulta;
  }
  const autorizado = config.gestaoAtivo
    ? await prisma.numeroAutorizado.findUnique({ where: { tenantId_telefone: { tenantId: tenant.id, telefone: contato } } })
    : null;
  // Numero do assistente pessoal nunca e cliente: conversa com o Agente de Gestao (responde
  // sobre agenda, estoque, validade, clientes, vendas, pagamentos...), mesmo sem cadastro la.
  const canal = autorizado?.ativo || alertas.ehNumeroDeAlerta(config, contato) ? "GESTAO" : "ATENDIMENTO";
  const conversa = await obterConversa(tenant.id, contato, canal, { nomeContato: evento.profileName || null });

  if (evento.fromMe) {
    if (!evento.text || (await mensagemPropria(conversa, evento))) return { ignorado: "eco" };
    if (await ehMensagemAutomaticaDoCelular(conversa, evento.text)) {
      await registrarMensagem(conversa, { autor: "SISTEMA", texto: `${PREFIXO_AUTOMATICA}${evento.text}`, externalId: evento.messageId || null });
      return { automatica: true };
    }
    // humano respondeu direto pelo WhatsApp: registra e pausa o agente nesta conversa
    await registrarMensagem(conversa, { autor: "HUMANO", texto: evento.text, externalId: evento.messageId || null });
    await pausar(conversa);
    await prisma.conversa.update({ where: { id: conversa.id }, data: { escalonamentoPendente: false } });
    return { pausado: true };
  }

  if (evento.messageId && (await prisma.mensagem.findFirst({ where: { externalId: evento.messageId, conversaId: conversa.id } }))) {
    return { ignorado: "duplicado" };
  }
  // audio e imagem viram texto para o agente (audio transcrito); antes eram ignorados
  if (evento.media) evento.text = await textoDaMidia(config, evento);
  if (!evento.text) return { ignorado: "sem_texto" };
  if (evento.profileName && !conversa.nomeContato) {
    await prisma.conversa.update({ where: { id: conversa.id }, data: { nomeContato: evento.profileName } });
  }
  await registrarMensagem(conversa, { autor: "CLIENTE", texto: evento.text, externalId: evento.messageId || null });
  // Resposta ao template da campanha ("Esta por ai?"): o sistema manda o seguimento, a IA espera.
  if (canal === "ATENDIMENTO" && (await campanhas.tratarResposta(tenant, conversa, evento.text, { agendarIa: (id) => agendar(id) }))) {
    return { conversaId: conversa.id, campanha: true };
  }
  if (canal === "ATENDIMENTO" && (await campanhas.encerrarSeNaoQuer(tenant, conversa, evento.text))) return { conversaId: conversa.id, campanha: "encerrada" };
  if (canal === "ATENDIMENTO" && (await respostaAoLembrete(tenant, conversa, evento.text))) return { conversaId: conversa.id, respostaAoLembrete: true };
  agendar(conversa.id);
  return { conversaId: conversa.id, canal };
}

// Resposta da cliente ao lembrete, tratada no sistema e nao pela IA (pedido da Dra, 10/11/2026: um
// "confirmado" virou pergunta para a IA; nos testes a IA ora esquecia de registrar a presenca, ora
// cancelava no "❌" sem perguntar).
// - botao "Confirmar": registra a presenca e responde na hora (true = IA nao responde);
// - confirmacao escrita logo depois do lembrete ("confirmado", "ok", "👍"): registra e a IA responde;
// - botao "Cancelar": pergunta se e para cancelar mesmo; o "sim" segue para a IA cancelar.
// - "❌" (ou "nao vou") logo depois do lembrete vale como o botao Cancelar (pedido da Dra, 13/11/2026).
const CONFIRMACAO_ESCRITA = /^(✅|✔|☑|👍|ok\b|okay|sim\b|confirm|estarei|vou sim|pode confirmar|combinado|certo\b|t[aá] confirmad)/i;
const CANCELAMENTO_ESCRITO = /^(❌|✖|❎|n[aã]o vou\b|n[aã]o posso ir|n[aã]o consigo ir)/i;

async function respostaAoLembrete(tenant, conversa, texto) {
  const t = String(texto || "").trim();
  const curta = t.length <= 60;
  const cancelaEscrito = t !== BOTAO_CANCELAR && curta && CANCELAMENTO_ESCRITO.test(t);
  const botaoConfirmar = t === BOTAO_CONFIRMAR;
  const botaoCancelar = t === BOTAO_CANCELAR || cancelaEscrito;
  const escrita = !botaoConfirmar && !botaoCancelar && curta && CONFIRMACAO_ESCRITA.test(t);
  if (!botaoConfirmar && !botaoCancelar && !escrita) return false;
  if (escrita || cancelaEscrito) {
    // so vale logo depois do lembrete (a ultima fala antes da cliente e do sistema)
    const anterior = await prisma.mensagem.findFirst({ where: { conversaId: conversa.id, autor: { not: "CLIENTE" } }, orderBy: { createdAt: "desc" }, select: { autor: true } });
    if (anterior?.autor !== "SISTEMA") return false;
  }
  const clienteId =
    conversa.clienteId || (await prisma.cliente.findUnique({ where: { tenantId_telefone: { tenantId: tenant.id, telefone: conversa.telefone } }, select: { id: true } }))?.id;
  if (!clienteId) return false;
  const lembretes = await prisma.automacaoEnvio.findMany({
    where: { tenantId: tenant.id, tipo: "LEMBRETE_ATENDIMENTO", sucesso: true, enviadoEm: { gt: new Date(Date.now() - 3 * 86400000) } },
    select: { referencia: true },
  });
  const ag = await prisma.agendamento.findFirst({
    where: { tenantId: tenant.id, clienteId, id: { in: lembretes.map((l) => l.referencia.split(":")[0]) }, status: { in: ["CONFIRMADO", "AGUARDANDO_PAGAMENTO"] }, inicio: { gt: new Date(Date.now() - 2 * 3600000) } },
    orderBy: { inicio: "asc" },
    select: { id: true },
  });
  if (!ag) return false;
  const serializado = await agendamentoService.obterSerializado(tenant.id, ag.id);
  const quando = `${serializado.data.slice(8, 10)}/${serializado.data.slice(5, 7)} às ${serializado.hora}`;
  if (botaoCancelar) {
    const servicos = serializado.servicos.map((s) => s.nome).join(" + ");
    await enviarTexto(tenant.id, conversa.telefone, `Quer mesmo cancelar o seu horário de ${servicos} do dia ${quando}? Se for isso, responda "sim". Se preferir, posso remarcar para outro dia.`, {
      autor: "AGENTE",
      clienteId,
    });
    log("agentes", "lembrete_cancelar_perguntou", { conversaId: conversa.id, agendamentoId: ag.id });
    return true;
  }
  await agendamentoService.confirmarPresenca(tenant.id, ag.id);
  log("agentes", "presenca_confirmada", { conversaId: conversa.id, agendamentoId: ag.id, botao: botaoConfirmar });
  if (!botaoConfirmar) return false;
  await enviarTexto(tenant.id, conversa.telefone, `Presença confirmada! ✅ Te esperamos dia ${quando}.`, { autor: "AGENTE", clienteId });
  return true;
}

// Aceita o token da URL (?token=, gerado por estabelecimento), o segredo da Uazapi no header
// ou a assinatura X-Hub-Signature-256 da Meta (quando o App Secret foi informado).
function webhookAutorizado({ provider, config, headers, query, rawBody }) {
  const iguais = (a, b) => {
    const x = Buffer.from(String(a || ""));
    const y = Buffer.from(String(b || ""));
    return x.length > 0 && x.length === y.length && require("crypto").timingSafeEqual(x, y);
  };
  if (config.webhookToken && iguais(query.token, config.webhookToken)) return true;
  const wc = config.whatsappConfig || {};
  if (provider === "uazapi" && wc.webhookSecret) {
    if (iguais(headers["x-webhook-secret"] || headers["x-uazapi-secret"] || query.secret, wc.webhookSecret)) return true;
  }
  if (provider === "meta" && wc.appSecret && rawBody) {
    const assinatura = String(headers["x-hub-signature-256"] || "").replace(/^sha256=/, "");
    const esperada = require("crypto").createHmac("sha256", wc.appSecret).update(rawBody).digest("hex");
    if (iguais(assinatura, esperada)) return true;
  }
  return false;
}

async function processarWebhook({ tenantSlug, provider, payload, headers = {}, query = {}, rawBody = null }) {
  const tenant = await prisma.tenant.findUnique({ where: { slug: tenantSlug } });
  if (!tenant) throw Object.assign(new Error("Estabelecimento nao encontrado."), { statusCode: 404 });
  const config = await getAgenteConfig(tenant.id);
  if (!webhookAutorizado({ provider, config, headers, query, rawBody })) {
    throw Object.assign(new Error("Webhook nao autorizado."), { statusCode: 401 });
  }
  // Historico da coexistencia e mensagem antiga: guarda antes de responder (erro aqui vira 500
  // e a Datafy reenvia). Nao passa pelo agente: nao pausa conversa nem gera resposta.
  if (provider === "meta" && (historicoCoex.ehEventoHistorico(payload) || historicoCoex.ehEntregaAntiga(payload))) {
    await historicoCoex.guardarBruto({ tenantId: tenant.id, payload, headers });
    setImmediate(() => historicoCoex.processarPendentes(tenant.id));
    return [{ historico: true }];
  }
  const eventos = provider === "meta" ? parseMeta(payload) : parseUazapi(payload);
  const resultados = [];
  for (const evento of eventos) {
    resultados.push(evento.eventType === "status" ? await registrarStatusEnvio(tenant.id, evento) : await processarEvento(tenant, config, evento));
  }
  return resultados;
}

// ---------- simulador (aba Agentes de IA) ----------

async function simular({ tenantId, telefone, texto, canal }) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const contato = normalizePhone(telefone);
  const conversa = await obterConversa(tenantId, contato, canal || "ATENDIMENTO");
  await registrarMensagem(conversa, { autor: "CLIENTE", texto });
  const antes = new Date();
  const resultado = await processarConversa(conversa.id, { simulacao: true });
  const respostas = await prisma.mensagem.findMany({
    where: { conversaId: conversa.id, createdAt: { gte: antes }, autor: { not: "CLIENTE" } },
    orderBy: { createdAt: "asc" },
  });
  return { tenant: tenant.slug, conversaId: conversa.id, respostas, resultado };
}

module.exports = { processarWebhook, processarConversa, pausar, devolverAoAgente, retomarPausasVencidas, enviarMensagemHumano, simular, pausaAtiva };
