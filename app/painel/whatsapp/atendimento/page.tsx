"use client";

import { useState, useEffect, useCallback } from "react";
import {
  MessageCircle, RefreshCw, Loader2, CheckCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

// ─── Tipos ──────────────────────────────────────────────────────────────────

interface Atendente {
  usuario_id: string;
  nome: string;
  assumiu: number;
  resolveu: number;
  pctResolveu: number;
  mensagens: number;
  primeiraRespMedia: number;
  duracaoMedia: number;
}

interface Cliente {
  numero: string;
  nome: string | null;
  grupos: string[];
  chamados: number;
  respMediaMin: number | null;
  respMedianaMin: number | null;
}

interface Assunto { label: string; c: number }

interface Relatorio {
  grupos: Array<{ id: string; nome: string }>;
  periodo: { inicio: string; fim: string };
  totalChamados: number;
  totalResolvidos: number;
  semSuporte: number;
  ruidoNaoAtendimento: number;
  truncadosPorAcesso: number;
  pctResolvidos: number;
  primeiraRespMediaMin: number;
  duracaoMediaMin: number;
  atendentes: Atendente[];
  clientesTop: Cliente[];
  assuntos: Assunto[];
}

interface Grupo { id: string; nome: string; monitorado: boolean }

// ─── Helpers ─────────────────────────────────────────────────────────────────

const PERIODOS = [
  { label: "Hoje", dias: 0 },
  { label: "7 dias", dias: 7 },
  { label: "30 dias", dias: 30 },
  { label: "90 dias", dias: 90 },
];

function isoInicio(dias: number) {
  const d = new Date();
  if (dias === 0) d.setHours(0, 0, 0, 0);
  else { d.setDate(d.getDate() - dias); d.setHours(0, 0, 0, 0); }
  return d.toISOString();
}
function isoFim() { return new Date().toISOString(); }

function pillClasse(valor: number, limites: { bom: number; ruim: number }, invertido = false) {
  const ok = invertido ? valor <= limites.bom : valor >= limites.bom;
  const mau = invertido ? valor > limites.ruim : valor < limites.ruim;
  if (ok) return "bg-emerald-50 text-emerald-700";
  if (mau) return "bg-red-50 text-red-700";
  return "bg-amber-50 text-amber-700";
}

function pillCliente(min: number | null) {
  if (min === null) return <span className="px-3 py-0.5 rounded-full text-xs font-semibold bg-zinc-100 text-zinc-500">N/A</span>;
  const cls = min > 8 ? "bg-red-50 text-red-700" : min > 3 ? "bg-amber-50 text-amber-700" : "bg-emerald-50 text-emerald-700";
  return <span className={`px-3 py-0.5 rounded-full text-xs font-semibold ${cls}`}>{min} min</span>;
}

function fmtDataBR(iso: string) {
  const d = new Date(iso);
  return d.toLocaleDateString("pt-BR");
}

// ─── Tile de KPI ─────────────────────────────────────────────────────────────

function Tile({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: "good" | "warn" }) {
  const borda = tone === "good" ? "border-t-emerald-400" : tone === "warn" ? "border-t-red-400" : "border-t-zinc-200";
  return (
    <div className={`bg-zinc-50 rounded-xl p-4 border-t-[3px] ${borda}`}>
      <p className="text-[11px] text-zinc-500 uppercase tracking-wide font-medium mb-1.5">{label}</p>
      <p className="text-2xl font-extrabold text-zinc-900">{value}</p>
      <p className="text-xs text-zinc-400 mt-1">{sub}</p>
    </div>
  );
}

// ─── Página principal ────────────────────────────────────────────────────────

export default function RelatorioAtendimentoPage() {
  const [grupos, setGrupos] = useState<Grupo[]>([]);
  const [grupoId, setGrupoId] = useState<string>("");
  const [periodo, setPeriodo] = useState<number | "custom">(30);
  const [customDesde, setCustomDesde] = useState("");
  const [customAte, setCustomAte] = useState("");
  const [dados, setDados] = useState<Relatorio | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/whatsapp/grupos?com_mensagens=true")
      .then((r) => r.json())
      .then((rows: Grupo[]) => setGrupos(rows.filter((g) => g.monitorado)))
      .catch(() => {});
  }, []);

  const carregar = useCallback(async () => {
    let desde: string, ate: string;
    if (periodo === "custom") {
      if (!customDesde || !customAte) return;
      desde = new Date(`${customDesde}T00:00:00`).toISOString();
      ate = new Date(`${customAte}T23:59:59`).toISOString();
    } else {
      desde = isoInicio(periodo);
      ate = isoFim();
    }

    setLoading(true);
    try {
      const params = new URLSearchParams();
      params.set("desde", desde);
      params.set("ate", ate);
      if (grupoId) params.set("grupo_id", grupoId);
      const res = await fetch(`/api/relatorios/atendimento?${params}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error ?? "Falha ao carregar relatório");
      }
      setDados(await res.json());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao carregar relatório");
      setDados(null);
    } finally {
      setLoading(false);
    }
  }, [periodo, customDesde, customAte, grupoId]);

  useEffect(() => { carregar(); }, [carregar]);

  const melhorar = dados?.atendentes.filter((a) => a.pctResolveu < 60 || a.primeiraRespMedia > 5) ?? [];

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">

      {/* Header */}
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-900 flex items-center gap-2">
            <MessageCircle className="h-6 w-6 text-indigo-500" />
            Atendimento via WhatsApp
          </h1>
          <p className="text-sm text-zinc-500 mt-1">
            Chamados, 1ª resposta, duração e resolução por atendente — grupos de suporte
          </p>
        </div>
        <Button
          variant="outline" size="sm"
          onClick={() => carregar()} disabled={loading}
          className="gap-1.5"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Atualizar
        </Button>
      </div>

      {/* Filtros */}
      <div className="flex items-center gap-3 flex-wrap">
        <select
          value={grupoId}
          onChange={(e) => setGrupoId(e.target.value)}
          className="text-xs border border-zinc-200 rounded-lg px-3 py-1.5 bg-white text-zinc-700"
        >
          <option value="">Todos os grupos (consolidado)</option>
          {grupos.map((g) => (
            <option key={g.id} value={g.id}>{g.nome}</option>
          ))}
        </select>
        <div className="flex items-center gap-2 flex-wrap">
          {PERIODOS.map((p) => (
            <button
              key={p.dias}
              onClick={() => setPeriodo(p.dias)}
              className="text-xs px-3 py-1 rounded-full border transition-colors"
              style={{
                backgroundColor: periodo === p.dias ? "#6366F1" : "#fff",
                color: periodo === p.dias ? "#fff" : "#52525B",
                borderColor: periodo === p.dias ? "#6366F1" : "#E4E4E7",
                fontWeight: periodo === p.dias ? 600 : 400,
              }}
            >
              {p.label}
            </button>
          ))}
          <button
            onClick={() => setPeriodo("custom")}
            className="text-xs px-3 py-1 rounded-full border transition-colors"
            style={{
              backgroundColor: periodo === "custom" ? "#6366F1" : "#fff",
              color: periodo === "custom" ? "#fff" : "#52525B",
              borderColor: periodo === "custom" ? "#6366F1" : "#E4E4E7",
              fontWeight: periodo === "custom" ? 600 : 400,
            }}
          >
            Período
          </button>
          {periodo === "custom" && (
            <span className="flex items-center gap-1.5 ml-1">
              <input
                type="date" value={customDesde}
                onChange={(e) => setCustomDesde(e.target.value)}
                className="text-xs border border-zinc-200 rounded-md px-2 py-1 text-zinc-700"
              />
              <span className="text-xs text-zinc-400">até</span>
              <input
                type="date" value={customAte}
                onChange={(e) => setCustomAte(e.target.value)}
                className="text-xs border border-zinc-200 rounded-md px-2 py-1 text-zinc-700"
              />
            </span>
          )}
        </div>
      </div>

      {loading && !dados ? (
        <div className="flex justify-center py-24">
          <Loader2 className="h-8 w-8 animate-spin text-zinc-300" />
        </div>
      ) : !dados ? (
        <p className="text-sm text-zinc-400 py-12 text-center">Sem dados para o período selecionado.</p>
      ) : (
        <>
          <p className="text-xs text-zinc-400">
            Período: {fmtDataBR(dados.periodo.inicio)} a {fmtDataBR(dados.periodo.fim)}
            {dados.grupos.length > 1 && ` · ${dados.grupos.length} grupos consolidados`}
          </p>

          {/* Tiles principais */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Tile
              label="Chamados" value={String(dados.totalChamados)}
              sub={`${dados.clientesTop.length} números distintos`}
            />
            <Tile
              label="Resolvidos" value={String(dados.totalResolvidos)}
              sub={`${dados.pctResolvidos}% do total`}
              tone={dados.pctResolvidos >= 60 ? "good" : undefined}
            />
            <Tile
              label="1ª resposta" value={`${dados.primeiraRespMediaMin} min`}
              sub="tempo médio até o suporte responder"
              tone={dados.primeiraRespMediaMin <= 5 ? "good" : dados.primeiraRespMediaMin > 10 ? "warn" : undefined}
            />
            <Tile
              label="Duração média" value={`${dados.duracaoMediaMin} min`}
              sub="até o cliente enviar o acesso remoto (quando houver)"
            />
          </div>

          {/* Tabela de atendentes */}
          <div className="bg-white border border-zinc-200 rounded-xl p-5">
            <p className="text-sm font-semibold text-zinc-700 mb-4">Por atendente</p>
            {dados.atendentes.length === 0 ? (
              <p className="text-sm text-zinc-400 py-8 text-center">Nenhum atendimento de suporte identificado no período.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[11px] text-zinc-400 uppercase tracking-wide border-b border-zinc-100">
                      <th className="py-2 pr-3">Atendente</th>
                      <th className="py-2 pr-3">Assumiu</th>
                      <th className="py-2 pr-3">Resolveu</th>
                      <th className="py-2 pr-3">1ª Resp.</th>
                      <th className="py-2 pr-3">% Resolvido</th>
                      <th className="py-2 pr-3">Duração média</th>
                      <th className="py-2 pr-3">Mensagens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dados.atendentes.map((a) => (
                      <tr key={a.usuario_id} className="border-b border-zinc-50">
                        <td className="py-2.5 pr-3 font-semibold text-zinc-900">{a.nome}</td>
                        <td className="py-2.5 pr-3 text-zinc-600">{a.assumiu}</td>
                        <td className="py-2.5 pr-3 text-zinc-600">{a.resolveu}</td>
                        <td className="py-2.5 pr-3">
                          <span className={`px-3 py-0.5 rounded-full text-xs font-semibold ${pillClasse(a.primeiraRespMedia, { bom: 5, ruim: 10 }, true)}`}>
                            {a.primeiraRespMedia} min
                          </span>
                        </td>
                        <td className="py-2.5 pr-3">
                          <span className={`px-3 py-0.5 rounded-full text-xs font-semibold ${pillClasse(a.pctResolveu, { bom: 60, ruim: 30 })}`}>
                            {a.pctResolveu}%
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 text-zinc-600">{a.duracaoMedia} min</td>
                        <td className="py-2.5 pr-3 text-zinc-600">{a.mensagens}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* O que melhorar */}
            <p className="text-sm font-semibold text-zinc-700 mt-6 mb-3">O que melhorar</p>
            {melhorar.length === 0 ? (
              <div className="bg-emerald-50 text-emerald-700 rounded-lg px-4 py-3 text-sm flex items-center gap-2">
                <CheckCircle className="h-4 w-4" />
                Todos dentro das metas neste período.
              </div>
            ) : (
              <div className="grid sm:grid-cols-2 gap-3">
                {melhorar.map((a) => (
                  <div key={a.usuario_id} className="bg-zinc-50 border-l-4 border-amber-400 rounded-lg px-4 py-3">
                    <p className="text-sm font-semibold text-zinc-900 mb-1">{a.nome}</p>
                    <ul className="text-xs text-zinc-600 space-y-1 list-disc pl-4">
                      {a.pctResolveu < 60 && (
                        <li>{a.pctResolveu}% dos chamados assumidos foram resolvidos por ele mesmo (resto foi repassado a outro atendente).</li>
                      )}
                      {a.primeiraRespMedia > 5 && (
                        <li>1ª resposta em média de {a.primeiraRespMedia} min — acima da meta de 5 min.</li>
                      )}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Clientes + Assuntos */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white border border-zinc-200 rounded-xl p-5">
              <p className="text-sm font-semibold text-zinc-700 mb-3">Números que mais abriram chamados</p>
              {dados.clientesTop.length === 0 ? (
                <p className="text-sm text-zinc-400 py-4 text-center">Sem dados</p>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[11px] text-zinc-400 uppercase tracking-wide border-b border-zinc-100">
                      <th className="py-2 pr-3">Telefone</th>
                      <th className="py-2 pr-3">Grupo</th>
                      <th className="py-2 pr-3">Chamados</th>
                      <th className="py-2 pr-3">Resp. cliente</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dados.clientesTop.slice(0, 10).map((c) => (
                      <tr key={c.numero} className="border-b border-zinc-50">
                        <td className="py-2 pr-3 font-medium text-zinc-900">{c.nome ?? c.numero}</td>
                        <td className="py-2 pr-3 text-zinc-500 text-xs" title={c.grupos.join(", ")}>
                          {c.grupos.length > 1 ? `${c.grupos[0]} +${c.grupos.length - 1}` : (c.grupos[0] ?? "—")}
                        </td>
                        <td className="py-2 pr-3 text-zinc-600">{c.chamados}</td>
                        <td className="py-2 pr-3">{pillCliente(c.respMediaMin)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="text-[10.5px] text-zinc-400 mt-3 italic leading-relaxed">
                &quot;Resp. cliente&quot; = tempo médio que o próprio cliente levou para responder depois
                de uma mensagem do suporte, dentro do mesmo chamado (pausas maiores que 60 min
                abrem um novo chamado e não entram nessa média).
              </p>
            </div>

            <div className="bg-white border border-zinc-200 rounded-xl p-5">
              <p className="text-sm font-semibold text-zinc-700 mb-3">Assuntos mais frequentes</p>
              {dados.assuntos.length === 0 ? (
                <p className="text-sm text-zinc-400 py-4 text-center">Nenhum assunto identificado pelas palavras-chave.</p>
              ) : (
                <ul className="space-y-2">
                  {dados.assuntos.map((a, i) => (
                    <li key={a.label} className="flex items-center gap-3 border-b border-zinc-50 pb-2">
                      <span className="w-5 h-5 rounded-full bg-indigo-50 text-indigo-600 text-xs font-bold flex items-center justify-center shrink-0">
                        {i + 1}
                      </span>
                      <span className="flex-1 text-zinc-700 text-sm">{a.label}</span>
                      <span className="font-bold text-zinc-900 text-sm">{a.c}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {/* Nota de rodapé */}
          <p className="text-[11px] text-zinc-400 text-center leading-relaxed">
            Todo chamado assumido pelo suporte foi considerado resolvido. &quot;Duração média&quot;: quando o
            suporte pede acesso remoto e o cliente envia (TeamViewer/AnyDesk/acesso ao servidor), o
            atendimento é considerado concluído pelo WhatsApp nesse momento — o trabalho feito depois,
            durante a conexão remota, não entra na conta
            {dados.truncadosPorAcesso > 0 && ` (${dados.truncadosPorAcesso} de ${dados.totalChamados} chamados tiveram a duração ajustada assim)`}.
            {dados.semSuporte > 0 && ` ${dados.semSuporte} chamado(s) no período não tiveram resposta de suporte.`}
            {dados.ruidoNaoAtendimento > 0 && ` ${dados.ruidoNaoAtendimento} conversa(s) foram identificadas como não endereçadas ao suporte (sem resposta e sem menção a um operador) e não entraram na contagem.`}
          </p>
        </>
      )}
    </div>
  );
}
