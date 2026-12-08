"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import {
  TrendingUp, RefreshCw, Loader2, MessageSquareText,
  CheckCircle2, AlertTriangle, XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

// ─── Paleta (validada com scripts/validate_palette.js da skill dataviz) ─────
// 8 hues categóricos, ordem fixa — nunca reciclar/gerar uma 9ª cor.
// "Sem classificação" usa o cinza de "Other", fora do conjunto categórico.

const COR = {
  grupos: "#257de0",      // slot 1 (blue)   — ranking de grupos (1 hue, magnitude)
  tipos: "#f47230",       // slot 2 (orange) — ranking de tipos (1 hue, magnitude)
  textPrimary: "#191919",
} as const;

// Status (bom/alerta/crítico) — escala fixa, nunca reaproveitada como categórica.
const STATUS = {
  good:     { icon: "#0a7a1d", bg: "#e9f7ec", text: "#0a7a1d" },
  warning:  { icon: "#92650a", bg: "#fef3dc", text: "#92650a" },
  critical: { icon: "#a92d2e", bg: "#fbe9e9", text: "#a92d2e" },
} as const;

// Mapeamento FIXO assunto → hue categórico (slots 1-8), usado só no chip da
// tabela (identidade "qual tipo", sempre ao lado do texto — nunca cor sozinha).
const ASSUNTOS_ORDEM = [
  "Sistema travado / erro",
  "Cupom Fiscal",
  "Nota Fiscal / NF-e",
  "TEF / Cartão",
  "Caixa / Fechamento",
  "Preço / Negociação",
  "Cadastro de item/produto",
  "Acesso remoto (TeamViewer/AnyDesk)",
];
const CORES_CATEGORICAS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const CORES_ASSUNTO: Record<string, string> = Object.fromEntries(
  ASSUNTOS_ORDEM.map((label, i) => [label, CORES_CATEGORICAS[i]]),
);
const COR_SEM_CLASSIFICACAO = "#9c9c9c";
// Assuntos novos além dos 8 hues fixos (ex.: "Impressora", "Conferência de caixa /
// Combustível") caem no mesmo cinza de "Sem classificação" — nunca gerar uma 9ª cor
// categórica (regra da paleta); o texto ao lado do chip já diferencia o rótulo.

// ─── Tipos ──────────────────────────────────────────────────────────────────

interface AssuntoTotal { assunto: string; total: number }

interface GrupoRanking {
  grupo_id: string;
  grupo_nome: string;
  total_chamados: number;
  resolvidos: number;
  pct_resolvido: number;
  sem_classificacao: number;
  primeira_resposta_media_min: number | null;
  duracao_media_min: number | null;
  assuntos: AssuntoTotal[];
}

interface Resposta {
  periodo: { desde: string; ate: string };
  grupos: GrupoRanking[];
}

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

function StatusPill({ pct }: { pct: number }) {
  const s = pct >= 60 ? STATUS.good : pct >= 30 ? STATUS.warning : STATUS.critical;
  const Icon = pct >= 60 ? CheckCircle2 : pct >= 30 ? AlertTriangle : XCircle;
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold" style={{ background: s.bg, color: s.text }}>
      <Icon className="h-3 w-3" style={{ color: s.icon }} /> {pct}%
    </span>
  );
}

/** Ranked horizontal bars — 1 hue, maior primeiro, valor na ponta (spec dataviz). */
function RankedBars({
  dados, cor, formatarValor,
}: {
  dados: Array<{ label: string; valor: number }>;
  cor: string;
  formatarValor?: (v: number) => string;
}) {
  const max = Math.max(...dados.map((d) => d.valor), 1);
  return (
    <div className="space-y-2.5">
      {dados.map((d) => {
        const pct = Math.max((d.valor / max) * 100, 2);
        return (
          <div key={d.label} className="flex items-center gap-3">
            <div className="w-40 shrink-0 text-sm text-[#191919] truncate" title={d.label}>{d.label}</div>
            <div className="flex-1 h-5 rounded-sm bg-[#f4f4f5] overflow-hidden">
              <div
                className="h-full rounded-r-[4px] transition-[width] duration-300"
                style={{ width: `${pct}%`, background: cor }}
              />
            </div>
            <div className="w-12 shrink-0 text-right text-sm font-semibold tabular-nums" style={{ color: COR.textPrimary }}>
              {formatarValor ? formatarValor(d.valor) : d.valor}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function StatTile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="bg-white border border-zinc-200 rounded-lg p-4">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className="text-2xl font-semibold text-[#191919] mt-1">{value}</p>
      {sub && <p className="text-xs text-zinc-400 mt-0.5">{sub}</p>}
    </div>
  );
}

// ─── Página principal ────────────────────────────────────────────────────────

export default function RankingGruposPage() {
  const [dados, setDados] = useState<GrupoRanking[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [periodo, setPeriodo] = useState<number | "custom">(30);
  const [customDesde, setCustomDesde] = useState("");
  const [customAte, setCustomAte] = useState("");
  const temDados = useRef(false);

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

    if (temDados.current) setRefreshing(true); else setLoading(true);
    try {
      const params = new URLSearchParams({ desde, ate });
      const res = await fetch(`/api/whatsapp/grupos/ranking-atendimento?${params}`);
      if (!res.ok) throw new Error("Falha ao carregar dados");
      const json: Resposta = await res.json();
      setDados(json.grupos);
      temDados.current = true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao carregar dados");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [periodo, customDesde, customAte]);

  useEffect(() => { carregar(); }, [carregar]);

  const totalChamados = dados.reduce((s, d) => s + d.total_chamados, 0);
  const totalResolvidos = dados.reduce((s, d) => s + d.resolvidos, 0);
  const pctResolvidoGeral = totalChamados ? Math.round((totalResolvidos / totalChamados) * 100) : 0;
  const respMedias = dados
    .filter((d) => d.primeira_resposta_media_min !== null)
    .map((d) => Number(d.primeira_resposta_media_min));
  const respMediaGeral = respMedias.length ? Math.round(respMedias.reduce((a, b) => a + b, 0) / respMedias.length) : null;

  const rankingGrupos = [...dados]
    .sort((a, b) => b.total_chamados - a.total_chamados)
    .slice(0, 12)
    .map((d) => ({ label: d.grupo_nome, valor: d.total_chamados }));

  const totaisPorTipo = new Map<string, number>();
  let totalSemClassificacao = 0;
  for (const g of dados) {
    totalSemClassificacao += g.sem_classificacao;
    for (const a of g.assuntos) totaisPorTipo.set(a.assunto, (totaisPorTipo.get(a.assunto) ?? 0) + a.total);
  }
  const rankingTipos = Array.from(totaisPorTipo.entries())
    .map(([label, valor]) => ({ label, valor }))
    .sort((a, b) => b.valor - a.valor);
  if (totalSemClassificacao > 0) rankingTipos.push({ label: "Sem classificação", valor: totalSemClassificacao });

  return (
    <div className={`p-6 max-w-6xl mx-auto space-y-6 transition-opacity ${refreshing ? "opacity-60" : ""}`}>
      {/* Header */}
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-900 flex items-center gap-2">
            <TrendingUp className="h-6 w-6" style={{ color: COR.grupos }} />
            Ranking de Grupos por Atendimento
          </h1>
          <p className="text-sm text-zinc-500 mt-1">
            Chamados por grupo, classificados por tipo de atendimento
          </p>
        </div>
        <Button
          variant="outline" size="sm"
          onClick={() => carregar()} disabled={loading || refreshing}
          className="gap-1.5"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          Atualizar
        </Button>
      </div>

      {/* Filtro de período — única linha, escopa tudo abaixo */}
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs text-zinc-500">Período:</span>
        {PERIODOS.map((p) => (
          <button
            key={p.dias}
            onClick={() => setPeriodo(p.dias)}
            className="text-xs px-3 py-1 rounded-full border transition-colors"
            style={{
              backgroundColor: periodo === p.dias ? COR.grupos : "#fff",
              color: periodo === p.dias ? "#fff" : "#52525B",
              borderColor: periodo === p.dias ? COR.grupos : "#E4E4E7",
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
            backgroundColor: periodo === "custom" ? COR.grupos : "#fff",
            color: periodo === "custom" ? "#fff" : "#52525B",
            borderColor: periodo === "custom" ? COR.grupos : "#E4E4E7",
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

      {loading ? (
        <div className="flex justify-center py-24">
          <Loader2 className="h-8 w-8 animate-spin text-zinc-300" />
        </div>
      ) : dados.length === 0 ? (
        <div className="flex flex-col items-center py-24 text-zinc-400">
          <MessageSquareText className="h-10 w-10 mb-3 text-zinc-200" />
          <p className="text-sm">Nenhum chamado encontrado no período</p>
        </div>
      ) : (
        <>
          {/* Stat tiles */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <StatTile label="Grupos com atendimento" value={String(dados.length)} />
            <StatTile label="Total de chamados" value={String(totalChamados)} />
            <StatTile label="Resolvidos" value={`${pctResolvidoGeral}%`} sub={`${totalResolvidos} de ${totalChamados}`} />
            <StatTile label="1ª resposta média" value={respMediaGeral !== null ? `${respMediaGeral} min` : "—"} />
          </div>

          {/* Dois rankings de 1 hue cada, lado a lado */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white border border-zinc-200 rounded-xl p-5">
              <p className="text-sm font-semibold text-zinc-700 mb-1">Chamados por grupo</p>
              <p className="text-xs text-zinc-400 mb-4">Top {rankingGrupos.length} no período, por volume</p>
              <RankedBars dados={rankingGrupos} cor={COR.grupos} />
            </div>
            <div className="bg-white border border-zinc-200 rounded-xl p-5">
              <p className="text-sm font-semibold text-zinc-700 mb-1">Chamados por tipo de atendimento</p>
              <p className="text-xs text-zinc-400 mb-4">Somado de todos os grupos do período</p>
              {rankingTipos.length === 0 ? (
                <p className="text-sm text-zinc-400 py-8 text-center">Nenhum chamado classificado ainda</p>
              ) : (
                <RankedBars
                  dados={rankingTipos}
                  cor={COR.tipos}
                />
              )}
            </div>
          </div>

          {/* Tabela detalhada — equivalente acessível dos dois rankings acima */}
          <div className="bg-white border border-zinc-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3 border-b border-zinc-100">
              <p className="text-sm font-semibold text-zinc-700">Detalhamento por grupo</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] text-zinc-400 uppercase tracking-wide border-b border-zinc-100">
                    <th className="py-2 pl-5 pr-3">Grupo</th>
                    <th className="py-2 pr-3">Chamados</th>
                    <th className="py-2 pr-3">Resolvido</th>
                    <th className="py-2 pr-3">1ª Resp.</th>
                    <th className="py-2 pr-3">Duração média</th>
                    <th className="py-2 pr-5">Principal assunto</th>
                  </tr>
                </thead>
                <tbody>
                  {[...dados].sort((a, b) => b.total_chamados - a.total_chamados).map((g) => (
                    <tr key={g.grupo_id} className="border-b border-zinc-50 hover:bg-zinc-50/60">
                      <td className="py-2.5 pl-5 pr-3 font-semibold text-zinc-900">{g.grupo_nome}</td>
                      <td className="py-2.5 pr-3 text-zinc-600 tabular-nums">{g.total_chamados}</td>
                      <td className="py-2.5 pr-3"><StatusPill pct={g.pct_resolvido} /></td>
                      <td className="py-2.5 pr-3 text-zinc-600 tabular-nums">
                        {g.primeira_resposta_media_min !== null ? `${g.primeira_resposta_media_min} min` : "—"}
                      </td>
                      <td className="py-2.5 pr-3 text-zinc-600 tabular-nums">
                        {g.duracao_media_min !== null ? `${g.duracao_media_min} min` : "—"}
                      </td>
                      <td className="py-2.5 pr-5">
                        {g.assuntos[0] ? (
                          <span className="inline-flex items-center gap-1.5 text-xs text-zinc-600">
                            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: CORES_ASSUNTO[g.assuntos[0].assunto] ?? COR_SEM_CLASSIFICACAO }} />
                            {g.assuntos[0].assunto} ({g.assuntos[0].total})
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
                            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: COR_SEM_CLASSIFICACAO }} />
                            Sem classificação
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
