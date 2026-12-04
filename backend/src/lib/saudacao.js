// Pedido da Dra. Barbara (Studio Bella, 04/12/2026): quando a resposta sai num dia diferente da
// ultima mensagem da conversa, ela comeca com "Oi, bom dia" (ou boa tarde/boa noite), em vez de
// emendar como se fosse a mesma conversa de ontem.
const { zonedParts } = require("./time");

function saudacaoDoHorario(tz, agora = new Date()) {
  const h = zonedParts(agora, tz || undefined).hour;
  if (h >= 5 && h < 12) return "bom dia";
  if (h >= 12 && h < 18) return "boa tarde";
  return "boa noite";
}

// true quando `anterior` caiu num dia (no fuso do estabelecimento) diferente de hoje
function outroDia(anterior, tz, agora = new Date()) {
  if (!anterior) return false;
  return zonedParts(anterior, tz || undefined).date !== zonedParts(agora, tz || undefined).date;
}

const JA_SAUDA = /\b(bom\s+dia|boa\s+tarde|boa\s+noite)\b/i;
// "Oi", "Oii", "Olá" no comeco (lookahead em vez de \b: o "á" nao conta como letra para o \b)
const OI = /^\s*(oi+e*|ol[aá])(?=[\s,!.?]|$)\s*([,!.]*)\s*/i;

// "Oi, Maria! Tudo bem?" -> "Oi, bom dia, Maria! Tudo bem?"; "Temos sim" -> "Oi, bom dia! Temos sim"
function comSaudacao(texto, saudacao) {
  const t = String(texto || "");
  if (!t.trim() || JA_SAUDA.test(t.slice(0, 80))) return t;
  const m = t.match(OI);
  if (m) {
    const resto = t.slice(m[0].length);
    if (!resto.trim()) return `Oi, ${saudacao}!`;
    return /[!.]/.test(m[2]) ? `Oi, ${saudacao}! ${resto}` : `Oi, ${saudacao}, ${resto}`;
  }
  return `Oi, ${saudacao}! ${t.trimStart()}`;
}

module.exports = { saudacaoDoHorario, outroDia, comSaudacao };
