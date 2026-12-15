// Aba "OpenClaw" na página do agente: o que o OpenClaw sabe AGORA (lido do pod), skills e histórico.
// ESM sem build: "react" e "@paperclipai/plugin-sdk/ui" são fornecidos pelo host.
import * as React from "react";
import { usePluginData, MarkdownBlock, Spinner } from "@paperclipai/plugin-sdk/ui";

const h = React.createElement;
const { useState } = React;

const css = {
  wrap: { display: "grid", gap: 16, padding: "8px 0", fontSize: 14 },
  muted: { opacity: 0.65, fontSize: 12 },
  tabs: { display: "flex", gap: 4, flexWrap: "wrap", borderBottom: "1px solid rgba(127,127,127,.25)" },
  tab: (on) => ({
    padding: "8px 12px", border: "none", background: "none", cursor: "pointer", color: "inherit", font: "inherit",
    borderBottom: on ? "2px solid currentColor" : "2px solid transparent", opacity: on ? 1 : 0.6, fontWeight: on ? 600 : 400,
  }),
  card: { border: "1px solid rgba(127,127,127,.25)", borderRadius: 8, padding: 12 },
  row: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 },
  btn: { border: "1px solid rgba(127,127,127,.35)", borderRadius: 6, background: "none", color: "inherit", padding: "4px 10px", cursor: "pointer", font: "inherit", fontSize: 12 },
  pre: { whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "ui-monospace, monospace", fontSize: 12, margin: 0, maxHeight: 520, overflow: "auto" },
  badge: (tone) => ({
    fontSize: 11, padding: "1px 8px", borderRadius: 999, whiteSpace: "nowrap",
    background: tone === "agent" ? "rgba(34,197,94,.15)" : tone === "paperclip" ? "rgba(59,130,246,.15)"
      : tone === "warn" ? "rgba(245,158,11,.18)" : tone === "bad" ? "rgba(239,68,68,.18)" : "rgba(127,127,127,.15)",
  }),
  bar: (pct) => ({ height: 6, borderRadius: 3, background: `linear-gradient(90deg, ${pct > 90 ? "#ef4444" : pct > 70 ? "#f59e0b" : "#22c55e"} ${pct}%, rgba(127,127,127,.2) ${pct}%)` }),
  warn: { border: "1px solid rgba(245,158,11,.5)", borderRadius: 8, padding: 10, fontSize: 12 },
};

function when(ms) {
  return ms ? new Date(ms).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "";
}

function splitFrontmatter(text) {
  const m = (text ?? "").match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  return m ? { fm: m[1], body: text.slice(m[0].length) } : { fm: null, body: text ?? "" };
}

const norm = (t) => (t ?? "").replace(/\r\n/g, "\n").trim();

// Compara o arquivo do pod com o campo do Harness/Runtime.
function SyncBadge({ file, configured, field }) {
  if (!configured) return h("span", { style: css.badge("") }, `Campo ${field} vazio no Harness/Runtime: o pod é a fonte`);
  if (norm(file?.content) === norm(configured)) return h("span", { style: css.badge("agent") }, "Igual ao Harness/Runtime ✓");
  return h("span", { style: css.badge("warn") }, "Diferente do Harness/Runtime: o pod recebe a versão do dashboard ao salvar o agente ou na próxima execução");
}

// Regras: o dashboard controla só o bloco do Paperclip dentro do AGENTS.md.
function RulesBadge({ file, configured }) {
  if (!configured) return h("span", { style: css.badge("") }, "Campo AGENTS.md vazio no Harness/Runtime: sem bloco do Paperclip");
  return norm(file?.content).includes(norm(configured))
    ? h("span", { style: css.badge("agent") }, "Bloco do Harness/Runtime presente ✓")
    : h("span", { style: css.badge("warn") }, "Bloco diferente do Harness/Runtime: o pod recebe a versão do dashboard ao salvar o agente ou na próxima execução");
}

function FileBlock({ title, file, hint, empty, limit, badge }) {
  const content = file?.content;
  const pct = limit && content ? Math.min(100, Math.round((content.length / limit) * 100)) : null;
  return h("div", { style: { display: "grid", gap: 8 } },
    title ? h("div", { style: { fontWeight: 600 } }, title) : null,
    h("div", { style: css.row },
      h("code", { style: css.muted }, file?.path ?? ""),
      h("span", { style: css.muted }, file?.modifiedAt ? `alterado em ${when(file.modifiedAt)}` : "")),
    badge ? h("div", null, badge) : null,
    hint ? h("div", { style: css.muted }, hint) : null,
    pct !== null ? h("div", { style: { display: "grid", gap: 4 } },
      h("div", { style: css.bar(pct) }),
      h("div", { style: css.muted }, `${content.length} de ${limit} caracteres (${pct}%)`)) : null,
    h("div", { style: css.card }, content ? h(MarkdownBlock, { content }) : h("div", { style: css.muted }, empty)));
}

function DailyNotes({ daily }) {
  const [open, setOpen] = useState(daily[0]?.file ?? null);
  if (!daily.length) return h("div", { style: css.muted }, "Nenhuma nota diária ainda.");
  return h("div", { style: { display: "grid", gap: 8 } },
    daily.map((d) => h("div", { key: d.file, style: css.card },
      h("div", { style: { ...css.row, cursor: "pointer" }, onClick: () => setOpen(open === d.file ? null : d.file) },
        h("div", { style: { fontWeight: 600 } }, d.file.replace(/\.md$/, "")),
        h("span", { style: css.muted }, `alterado em ${when(d.modifiedAt)}`)),
      open === d.file ? h("div", { style: { marginTop: 8 } }, h(MarkdownBlock, { content: d.content })) : null)));
}

function SkillBody({ companyId, agentId, root, path }) {
  const { data, loading, error } = usePluginData("openclaw-skill", { companyId, agentId, root, path });
  if (loading) return h(Spinner, { size: "sm" });
  if (error) return h("div", { style: css.muted }, `Erro: ${error.message}`);
  const { fm, body } = splitFrontmatter(data?.content);
  return h("div", { style: { display: "grid", gap: 8 } },
    fm ? h("div", { style: { ...css.pre, ...css.muted } }, fm) : null,
    h(MarkdownBlock, { content: body }));
}

function SkillsView({ skills, companyId, agentId }) {
  const [open, setOpen] = useState(null);
  const [showBundled, setShowBundled] = useState(false);
  const own = skills.filter((s) => !s.bundled), bundled = skills.filter((s) => s.bundled);
  const item = (s) => {
    const id = `${s.root}:${s.path}`;
    return h("div", { key: id, style: css.card },
      h("div", { style: { ...css.row, cursor: "pointer" }, onClick: () => setOpen(open === id ? null : id) },
        h("div", null,
          h("div", { style: { fontWeight: 600 } }, s.name),
          h("div", { style: css.muted }, s.description || s.path)),
        h("div", { style: { display: "flex", gap: 8, alignItems: "center" } },
          h("span", { style: css.badge(s.origin === "workspace" ? "agent" : "") }, s.originLabel),
          h("span", { style: css.muted }, when(s.modifiedAt)))),
      open === id ? h("div", { style: { marginTop: 12 } }, h(SkillBody, { companyId, agentId, root: s.root, path: s.path })) : null);
  };
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { style: css.muted }, "Skills do workspace (skills/) têm prioridade sobre as instaladas e as de fábrica. Cada mudança aparece no Histórico."),
    h("div", { style: { fontWeight: 600, marginTop: 4 } }, `Do agente e instaladas (${own.length})`),
    own.length ? own.map(item) : h("div", { style: css.muted }, "Nenhuma ainda."),
    h("div", { style: css.row },
      h("div", { style: { fontWeight: 600, marginTop: 8 } }, `De fábrica (${bundled.length})`),
      h("button", { style: css.btn, onClick: () => setShowBundled(!showBundled) }, showBundled ? "Esconder" : "Mostrar")),
    showBundled ? bundled.map(item) : null);
}

function Patch({ text }) {
  return h("div", { style: css.pre }, (text ?? "").split("\n").map((l, i) => {
    let color;
    if (l.startsWith("+") && !l.startsWith("+++")) color = "#22c55e";
    else if (l.startsWith("-") && !l.startsWith("---")) color = "#ef4444";
    else if (l.startsWith("@@") || l.startsWith("diff --git")) color = "#60a5fa";
    return h("div", { key: i, style: color ? { color } : undefined }, l || " ");
  }));
}

function CommitBody({ companyId, agentId, hash }) {
  const { data, loading, error } = usePluginData("openclaw-commit", { companyId, agentId, hash });
  if (loading) return h(Spinner, { size: "sm" });
  if (error) return h("div", { style: css.muted }, `Erro: ${error.message}`);
  return h(Patch, { text: data?.patch });
}

function HistoryView({ history, companyId, agentId }) {
  const [open, setOpen] = useState(null);
  if (!history.length) return h("div", { style: css.card }, h("div", { style: css.muted }, "Sem histórico ainda: ele começa na próxima execução do agente."));
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { style: css.muted }, "Uma versão por execução: quem mudou (OpenClaw ou o dashboard do Paperclip) e o que mudou em SOUL, AGENTS, IDENTITY, USER, MEMORY, notas diárias e skills. Clique para ver a diferença."),
    history.map((c) => h("div", { key: c.hash, style: css.card },
      h("div", { style: { ...css.row, cursor: "pointer" }, onClick: () => setOpen(open === c.hash ? null : c.hash) },
        h("div", null,
          h("div", null, c.subject),
          h("div", { style: css.muted }, `${when(Date.parse(c.date))} · ${c.hash}${c.stat ? ` · ${c.stat}` : ""}`)),
        h("span", { style: css.badge(c.author === "OpenClaw" ? "agent" : c.author === "Paperclip" ? "paperclip" : "") }, c.author)),
      open === c.hash ? h("div", { style: { marginTop: 12 } }, h(CommitBody, { companyId, agentId, hash: c.hash })) : null)));
}

const MODE_LABEL = {
  open: "Liberado: qualquer site HTTPS",
  allowlist: "Só a lista (+ Anthropic)",
  blocked: "Bloqueado (só Anthropic)",
};

function NetworkView({ companyId, agentId }) {
  const { data, loading, error, refresh } = usePluginData("openclaw-egress", { companyId, agentId });
  const [showAllowed, setShowAllowed] = useState(false);
  if (loading && !data) return h(Spinner, { size: "sm" });
  if (error) return h("div", { style: css.card }, `Não consegui ler a rede: ${error.message}`);
  const restrictedWanted = data.mode !== "open";
  const inSync = (data.effective === "restricted") === restrictedWanted;
  const denied = data.events.filter((e) => !e.ok);
  const allowed = data.events.filter((e) => e.ok);
  const byHost = {};
  for (const e of allowed) { const k = `${e.host}:${e.port}`; byHost[k] = byHost[k] || { n: 0, last: e.t }; byHost[k].n += 1; }
  return h("div", { style: { display: "grid", gap: 12 } },
    h("div", { style: css.card },
      h("div", { style: css.row },
        h("div", null,
          h("div", { style: { fontWeight: 600 } }, `Acesso à internet: ${MODE_LABEL[data.mode]}`),
          h("div", { style: css.muted }, "Configure em Harness/Runtime → Acesso à internet e Hosts permitidos. A Anthropic e o Paperclip ficam sempre liberados.")),
        h("button", { style: css.btn, onClick: () => refresh() }, loading ? "Atualizando…" : "Atualizar")),
      h("div", { style: { marginTop: 8 } },
        inSync
          ? h("span", { style: css.badge("agent") }, data.effective === "restricted" ? (data.proxyReady ? "Valendo no pod ✓ (proxy de saída ativo)" : "Proxy de saída subindo…") : "Valendo no pod ✓")
          : h("span", { style: css.badge("warn") }, "Pendente: o modo novo ainda não vale no pod. Ele é aplicado ao salvar (se o agente não estiver executando) ou no início da próxima execução; o pod reinicia."))),
    restrictedWanted ? h("div", { style: css.card },
      h("div", { style: { fontWeight: 600, marginBottom: 6 } }, `Permitidos (${data.rules.length})`),
      data.rules.map((r, i) => h("div", { key: i, style: { ...css.row, padding: "2px 0" } },
        h("code", null, `${r.kind === "suffix" ? "*." : ""}${r.value}${r.port !== 443 ? `:${r.port}` : ""}`),
        h("span", { style: css.muted }, r.fixed ? `sempre (${r.note})` : r.kind === "cidr" ? "IP/rede" : r.kind === "suffix" ? "domínio e subdomínios" : "domínio"))),
      data.invalid.length ? h("div", { style: { marginTop: 8 } }, h("span", { style: css.badge("bad") }, `Ignorados (formato inválido): ${data.invalid.join(", ")}`)) : null) : null,
    data.effective === "restricted" ? h("div", { style: css.card },
      h("div", { style: { fontWeight: 600, marginBottom: 6 } }, `Tentativas bloqueadas (${denied.length})`),
      h("div", { style: { ...css.muted, marginBottom: 6 } }, "Cada vez que o agente tenta sair para um host fora da lista. Hosts estranhos aqui podem indicar um documento ou site tentando enganar o agente."),
      denied.length
        ? denied.slice(0, 100).map((e, i) => h("div", { key: i, style: { ...css.row, padding: "2px 0" } },
            h("code", null, `${e.host}:${e.port}`),
            h("span", { style: css.muted }, `${when(Date.parse(e.t))}${e.reason ? ` · ${e.reason}` : ""}`)))
        : h("div", { style: css.muted }, "Nenhuma."),
      h("div", { style: { ...css.row, marginTop: 10 } },
        h("div", { style: { fontWeight: 600 } }, `Conexões permitidas (${allowed.length})`),
        h("button", { style: css.btn, onClick: () => setShowAllowed(!showAllowed) }, showAllowed ? "Esconder" : "Mostrar")),
      showAllowed ? Object.entries(byHost).map(([k, v]) => h("div", { key: k, style: { ...css.row, padding: "2px 0" } },
        h("code", null, k), h("span", { style: css.muted }, `${v.n}× · última ${when(Date.parse(v.last))}`))) : null,
      h("div", { style: { ...css.muted, marginTop: 8 } }, "O registro fica no proxy e recomeça quando o agente é pausado e retomado.")) : null);
}

export function OpenClawAgentTab({ context }) {
  const companyId = context.companyId, agentId = context.entityId;
  const [tab, setTab] = useState("identity");
  const { data, loading, error, refresh } = usePluginData("openclaw-state", { companyId, agentId });

  if (loading && !data) return h("div", { style: css.wrap }, h(Spinner, { label: "Lendo o pod do OpenClaw" }));
  if (error) return h("div", { style: css.wrap }, h("div", { style: css.card }, `Não consegui ler o pod: ${error.message}`));
  if (!data?.supported) return h("div", { style: css.wrap }, h("div", { style: css.muted }, "Este agente não usa o OpenClaw Kubernetes."));
  if (!data.running) return h("div", { style: css.wrap }, h("div", { style: css.card }, "O pod do OpenClaw está parado (agente pausado). Retome o agente para ver os arquivos."));

  const f = data.files;
  const tabs = [
    ["identity", "Personalidade (SOUL/IDENTITY)"], ["rules", "Regras (AGENTS.md)"], ["memory", "Memória"], ["user", "Perfil"],
    ["skills", `Skills (${data.skills.length})`], ["history", `Histórico (${data.history.length})`], ["network", "Rede"],
  ];
  const cfg = data.configured ?? {};
  let body;
  if (tab === "identity") body = h("div", { style: { display: "grid", gap: 20 } },
    h(FileBlock, { title: "SOUL.md", file: f.soul, badge: h(SyncBadge, { file: f.soul, configured: cfg.soul, field: "SOUL.md" }), empty: "Sem SOUL.md.", hint: "Persona e tom, injetado em toda sessão. Edite no Harness/Runtime." }),
    h(FileBlock, { title: "IDENTITY.md", file: f.identity, badge: h(SyncBadge, { file: f.identity, configured: cfg.identity, field: "IDENTITY.md" }), empty: "Sem IDENTITY.md.", hint: "Nome, vibe e emoji." }));
  else if (tab === "rules") body = h(FileBlock, { file: f.agents, badge: h(RulesBadge, { file: f.agents, configured: cfg.agentsRules }), empty: "Sem AGENTS.md.", hint: "Regras de operação e de memória, carregadas em toda sessão. O campo AGENTS.md do Harness/Runtime controla só o bloco \"Regras deste agente (Paperclip)\" no fim; o resto é do OpenClaw." });
  else if (tab === "memory") body = h("div", { style: { display: "grid", gap: 20 } },
    h(FileBlock, { title: "MEMORY.md", file: f.memory, empty: "O OpenClaw ainda não escreveu memória de longo prazo.", hint: "Fatos e decisões duráveis, curados pelo próprio OpenClaw." }),
    h("div", { style: { fontWeight: 600 } }, "Notas diárias (memory/AAAA-MM-DD.md)"),
    h(DailyNotes, { daily: data.daily }));
  else if (tab === "user") body = h(FileBlock, { file: f.user, limit: data.limits.user, empty: "Sem USER.md.", hint: "O que o OpenClaw sabe de quem ele atende. Começa com o USER.md inicial do Harness/Runtime (gravado uma vez); depois o OpenClaw mantém." });
  else if (tab === "skills") body = h(SkillsView, { skills: data.skills, companyId, agentId });
  else if (tab === "network") body = h(NetworkView, { companyId, agentId });
  else body = h(HistoryView, { history: data.history, companyId, agentId });

  return h("div", { style: css.wrap },
    h("div", { style: css.row },
      h("div", { style: css.muted }, "Arquivos vivos do workspace do OpenClaw: o que ele sabe agora, não só o que foi configurado."),
      h("button", { style: css.btn, onClick: () => refresh() }, loading ? "Atualizando…" : "Atualizar")),
    data.bootstrapPresent ? h("div", { style: css.warn }, "BOOTSTRAP.md ainda existe no workspace (ritual de primeiro contato). Ele é removido na próxima execução pelo Paperclip.") : null,
    h("div", { style: css.tabs }, tabs.map(([k, label]) => h("button", { key: k, style: css.tab(tab === k), onClick: () => setTab(k) }, label))),
    body);
}
