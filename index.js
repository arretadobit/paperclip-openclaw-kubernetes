// OpenClaw Kubernetes — adapter. O pod persistente do agente é criado/pausado/removido pelo
// plugin "OpenClaw Kubernetes" (ciclo de vida do agente). Aqui encontramos o pod, sincronizamos os
// arquivos do workspace do OpenClaw (SOUL.md, AGENTS.md, IDENTITY.md, USER.md inicial), entregamos
// o token da execução, delegamos ao adapter oficial openclaw_gateway (WebSocket) e, no fim,
// relatamos e versionamos o que o próprio OpenClaw mudou na memória e nas skills.
import { execute as gatewayExecute } from "@paperclipai/adapter-openclaw-gateway/server";
import {
  NAMESPACE, TOKEN_DIR, paperclipUrl, str, kubectl, resourceName, readSecretField, nodePort,
  waitHealthy, exists, currentModel, setModel, podExec, approveDevice, deviceIdFromPem, MODELS,
} from "./k8s.js";
import {
  FILES, BOOTSTRAP, DAILY_DIR, WORKSPACE, OC_HOME, SKILL_DIRS, WRITE_IF_CHANGED, readFile, withManagedBlock,
  historyCommit, listPodSkills, snapshot, BLOCK_BEGIN,
} from "./oc-pod-files.js";

export const type = "openclaw_kubernetes";
export const label = "OpenClaw Kubernetes";
export const models = MODELS;

export const agentConfigurationDoc = `# openclaw_kubernetes
OpenClaw num pod persistente por agente no k3s (namespace ${NAMESPACE}).
O plugin "OpenClaw Kubernetes" cria o pod ao finalizar o setup do agente, para ao pausar,
religa ao retomar e remove ao terminar. A chave do modelo fica nas configurações do plugin.
Campos: model (opcional; padrão do plugin), sessionKeyStrategy, timeoutSec, instructions (prompt extra por execução),
soul (SOUL.md), agentsRules (bloco no fim do AGENTS.md), identity (IDENTITY.md), userSeed (USER.md inicial),
reportChanges (avisar quando o OpenClaw mudar memória, perfil ou skills).
Histórico: a cada execução o workspace (SOUL/AGENTS/IDENTITY/USER/MEMORY, memory/ e skills/) é versionado em git
dentro do pod (${OC_HOME}/.paperclip-history) e aparece na aba "OpenClaw" do agente.`;

async function resolveTarget(ctx, log) {
  const config = ctx.config ?? {};
  const name = resourceName(ctx.agent.id);
  if (!(await exists(name))) {
    throw new Error(`OpenClaw Kubernetes: o pod do agente (${NAMESPACE}/${name}) não existe. Verifique o plugin "OpenClaw Kubernetes" e pause/retome o agente para recriá-lo.`);
  }
  const wanted = str(config.model);
  if (wanted && /^[A-Za-z0-9._-]+$/.test(wanted) && wanted !== (await currentModel(name))) {
    await log(`[openclaw-kubernetes] trocando modelo para ${wanted}\n`);
    await setModel(name, wanted);
    await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=300s"]);
  }
  const port = await nodePort(name);
  const token = await readSecretField(name, "OPENCLAW_GATEWAY_TOKEN");
  const pem = await readSecretField(name, "DEVICE_PRIVATE_KEY_PEM");
  if (!port || !token || !pem) throw new Error(`OpenClaw Kubernetes: Service/Secret do pod ${name} ausente.`);
  if (!(await waitHealthy(port, 300_000))) {
    throw new Error(`OpenClaw Kubernetes: pod ${name} não respondeu /readyz (o agente está pausado?).`);
  }
  await log(`[openclaw-kubernetes] pod ${name} pronto em 127.0.0.1:${port}\n`);
  return { name, url: `ws://127.0.0.1:${port}`, token, pem, paperclipUrl: (await paperclipUrl()).url };
}

function instructions(config, tokenFile, runId) {
  const base = str(config.instructions);
  const api = [
    "You are running as a Paperclip agent. Paperclip API access for this run:",
    `- The run-scoped API token is the content of the file ${tokenFile}. Read it only from the shell, e.g.`,
    `  curl -s -H "Authorization: Bearer $(cat ${tokenFile})" -H "X-Paperclip-Run-Id: ${runId}" -H "Content-Type: application/json" ...`,
    "  Never print, echo or paste the token itself.",
    "- When the task is finished, set the issue status to done before ending the run.",
  ].join("\n");
  return base ? `${base}\n\n${api}` : api;
}

function gatewayConfig(config, target, tokenFile, runId) {
  const timeoutSec = Number(config.timeoutSec) > 0 ? Number(config.timeoutSec) : 900;
  return {
    url: target.url,
    authToken: target.token,
    devicePrivateKeyPem: target.pem,
    autoPairOnFirstConnect: false, // o gateway não dá operator.pairing a este cliente: aprovamos por dentro do pod
    paperclipApiUrl: target.paperclipUrl,
    claimedApiKeyPath: tokenFile,
    sessionKeyStrategy: ["issue", "fixed", "run"].includes(str(config.sessionKeyStrategy)) ? str(config.sessionKeyStrategy) : "issue",
    timeoutSec,
    payloadTemplate: { message: instructions(config, tokenFile, runId) },
  };
}

function withNewline(text) { return text.endsWith("\n") ? text : `${text}\n`; }

// Campos do dashboard -> arquivos do workspace. Campo vazio = não mexe no arquivo do pod.
async function syncFiles(name, config, log) {
  const soul = str(config.soul);
  if (soul && (await podExec(name, WRITE_IF_CHANGED(FILES.soul), withNewline(soul))).includes("changed")) {
    await log("[openclaw-kubernetes] SOUL.md atualizado a partir do dashboard\n");
  }
  const identity = str(config.identity);
  if (identity && (await podExec(name, WRITE_IF_CHANGED(FILES.identity), withNewline(identity))).includes("changed")) {
    await log("[openclaw-kubernetes] IDENTITY.md atualizado a partir do dashboard\n");
  }
  const rules = str(config.agentsRules);
  const agents = await readFile(name, FILES.agents);
  if (rules || agents.includes(BLOCK_BEGIN)) {
    const next = withManagedBlock(agents, rules);
    if (next && (await podExec(name, WRITE_IF_CHANGED(FILES.agents), next)).includes("changed")) {
      await log(`[openclaw-kubernetes] AGENTS.md: bloco do Paperclip ${rules ? "atualizado" : "removido"}\n`);
    }
  }
  const seed = str(config.userSeed);
  if (seed) {
    // Uma vez só: depois o próprio OpenClaw mantém o USER.md. A marca fica fora do histórico (.paperclip/).
    const out = await podExec(name, `set -e; M='${WORKSPACE}/.paperclip/user-seeded'; if [ -f "$M" ]; then cat > /dev/null; exit 0; fi
mkdir -p "$(dirname "$M")"; cat > '${FILES.user}.paperclip-tmp'; mv -f '${FILES.user}.paperclip-tmp' '${FILES.user}'; date -u > "$M"; echo seeded`, withNewline(seed));
    if (out.includes("seeded")) await log("[openclaw-kubernetes] USER.md inicial gravado (a partir de agora o OpenClaw mantém)\n");
  }
  // BOOTSTRAP.md é o ritual do primeiro contato (pergunta nome e avatar ao usuário). Num agente de tarefas
  // ele nunca termina e é injetado em toda sessão: removemos (é o que o próprio ritual faz ao concluir).
  if ((await podExec(name, `if [ -f '${BOOTSTRAP}' ]; then rm -f '${BOOTSTRAP}'; echo removed; fi`)).includes("removed")) {
    await log("[openclaw-kubernetes] BOOTSTRAP.md removido (ritual de primeiro contato não se aplica a tarefas)\n");
  }
}

function lines(text) { return (text ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !/^#{1,6}(\s|$)/.test(l)); }
function clip(t, n = 280) { const x = t.replace(/\s+/g, " ").trim(); return x.length > n ? `${x.slice(0, n)}…` : x; }

function describeChanges(before, after, config) {
  const out = [];
  const diffLines = (label, path) => {
    const a = lines(before.files[path]), b = lines(after.files[path]);
    const added = b.filter((l) => !a.includes(l)), removed = a.filter((l) => !b.includes(l));
    if (!added.length && !removed.length) return;
    out.push(`**${label}**`);
    for (const l of added.slice(0, 15)) out.push(`- \`+\` ${clip(l)}`);
    for (const l of removed.slice(0, 15)) out.push(`- \`−\` ${clip(l)}`);
    if (added.length + removed.length > 30) out.push("- (mais mudanças na aba OpenClaw → Histórico)");
  };
  diffLines("MEMORY.md (memória de longo prazo)", FILES.memory);
  diffLines("USER.md (perfil)", FILES.user);
  const daily = new Set([...Object.keys(before.files), ...Object.keys(after.files)].filter((p) => p.startsWith(`${DAILY_DIR}/`)));
  for (const p of [...daily].sort()) diffLines(`memory/${p.slice(DAILY_DIR.length + 1)} (nota diária)`, p);
  for (const [label, path, managed] of [["SOUL.md", FILES.soul, str(config.soul)], ["IDENTITY.md", FILES.identity, str(config.identity)], ["AGENTS.md", FILES.agents, ""]]) {
    if ((before.files[path] ?? "") !== (after.files[path] ?? "")) {
      out.push(`**${label}** alterado pelo OpenClaw${managed ? " (o dashboard manda: volta ao texto do dashboard na próxima execução)" : ""}`);
    }
  }
  const sk = [];
  for (const [k, h] of Object.entries(after.skills)) {
    if (!(k in before.skills)) sk.push(`- nova: \`${k}\``);
    else if (before.skills[k] !== h) sk.push(`- alterada: \`${k}\``);
  }
  for (const k of Object.keys(before.skills)) if (!(k in after.skills)) sk.push(`- removida: \`${k}\``);
  if (sk.length) out.push("**Skills**", ...sk);
  return out;
}

async function postComment(ctx, baseUrl, issueId, body, log) {
  try {
    const r = await fetch(`${baseUrl}/api/issues/${encodeURIComponent(issueId)}/comments`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${ctx.authToken}`, "X-Paperclip-Run-Id": String(ctx.runId), "Content-Type": "application/json" },
      body: JSON.stringify({ body }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) await log(`[openclaw-kubernetes] aviso: comentário de mudanças recusado (HTTP ${r.status})\n`);
  } catch (e) {
    await log(`[openclaw-kubernetes] aviso: não consegui comentar as mudanças: ${e.message}\n`);
  }
}

async function reportChanges(ctx, target, before, log) {
  const config = ctx.config ?? {};
  if (str(config.reportChanges) === "off" || !before) return;
  let after;
  try { after = await snapshot(target.name); } catch (e) {
    await log(`[openclaw-kubernetes] aviso: não consegui ler os arquivos após a execução: ${e.message}\n`);
    return;
  }
  const out = describeChanges(before, after, config);
  if (!out.length) return;
  const body = ["OpenClaw atualizou os próprios arquivos nesta execução:", "", ...out].join("\n");
  await log(`[openclaw-kubernetes] ${body}\n`);
  const issueId = str(ctx.context?.taskId) || str(ctx.context?.issueId);
  if (issueId && ctx.authToken) await postComment(ctx, target.paperclipUrl, issueId, body, log);
}

async function describeRun(ctx) {
  const run = `run ${String(ctx.runId ?? "").slice(0, 8)}`;
  const issueId = str(ctx.context?.taskId) || str(ctx.context?.issueId);
  if (!issueId || !ctx.authToken) return run;
  try {
    const base = (await paperclipUrl()).url;
    const r = await fetch(`${base}/api/issues/${encodeURIComponent(issueId)}`, {
      headers: { "Authorization": `Bearer ${ctx.authToken}`, "X-Paperclip-Run-Id": String(ctx.runId) },
      signal: AbortSignal.timeout(5_000),
    });
    if (!r.ok) return run;
    const i = await r.json();
    const full = str(i.title).replace(/\s+/g, " ");
    const title = full.length > 80 ? `${full.slice(0, 80).replace(/\s+\S*$/, "")}…` : full;
    return `${i.identifier ?? "tarefa"}${title ? ` · ${title}` : ""} (${run})`;
  } catch { return run; }
}

async function recordHistory(name, author, message, log) {
  try {
    const hash = await historyCommit(name, author, message);
    if (hash === "nogit") await log("[openclaw-kubernetes] aviso: git ausente na imagem; histórico desativado\n");
    else if (hash) await log(`[openclaw-kubernetes] histórico: ${hash} ${author} — ${message}\n`);
  } catch (e) {
    await log(`[openclaw-kubernetes] aviso: não consegui gravar o histórico: ${e.message}\n`);
  }
}

export async function execute(ctx) {
  const log = async (msg) => { try { await ctx.onLog?.("stdout", msg); } catch { /* ignore */ } };
  const config = ctx.config ?? {};
  const target = await resolveTarget(ctx, log);
  const runLabel = await describeRun(ctx);
  await recordHistory(target.name, "OpenClaw", `Mudanças fora das execuções do Paperclip (antes de ${runLabel})`, log);
  await syncFiles(target.name, config, log);
  await recordHistory(target.name, "Paperclip", `Dashboard: SOUL / AGENTS / IDENTITY / USER inicial (antes de ${runLabel})`, log);
  let before = null;
  if (str(config.reportChanges) !== "off") {
    try { before = await snapshot(target.name); } catch (e) {
      await log(`[openclaw-kubernetes] aviso: não consegui ler os arquivos antes da execução: ${e.message}\n`);
    }
  }
  const safeRun = String(ctx.runId).replace(/[^A-Za-z0-9-]/g, "");
  const tokenFile = `${TOKEN_DIR}/${safeRun}.token`;
  if (ctx.authToken) {
    await podExec(target.name, `umask 077 && mkdir -p ${TOKEN_DIR} && cat > ${tokenFile}`, ctx.authToken);
    await log("[openclaw-kubernetes] token da execução entregue ao pod (arquivo 600, removido ao final)\n");
  } else {
    await log("[openclaw-kubernetes] aviso: sem token de execução; o OpenClaw não poderá atualizar a tarefa\n");
  }
  const run = () => gatewayExecute({ ...ctx, config: gatewayConfig(config, target, tokenFile, safeRun) });
  try {
    let result = await run();
    if (result?.errorCode === "openclaw_gateway_pairing_required") {
      // 1ª execução do agente: o gateway registrou o pedido de pareamento; aprovamos só este dispositivo e repetimos.
      const state = await approveDevice(target.name, deviceIdFromPem(target.pem));
      await log(`[openclaw-kubernetes] pareamento do dispositivo: ${state}\n`);
      if (state === "approved" || state === "already") result = await run();
    }
    return result;
  } finally {
    await reportChanges(ctx, target, before, log);
    await recordHistory(target.name, "OpenClaw", `Execução ${runLabel}`, log);
    if (ctx.authToken) {
      try { await podExec(target.name, `rm -f ${tokenFile}`); } catch { /* best effort */ }
    }
  }
}

export async function listSkills(ctx) {
  const snap = { adapterType: type, supported: true, mode: "persistent", desiredSkills: [], entries: [], warnings: [] };
  const name = resourceName(ctx.agentId);
  try {
    if (!(await exists(name))) throw new Error("pod ausente");
    for (const sk of await listPodSkills(name)) {
      snap.desiredSkills.push(sk.key);
      snap.entries.push({
        key: sk.key, runtimeName: sk.name, desired: true, managed: false, state: "installed",
        origin: sk.bundled ? "external_unknown" : "user_installed", originLabel: sk.originLabel,
        locationLabel: `${SKILL_DIRS[sk.root].dir.replace(OC_HOME, "~/.openclaw")}/${sk.path}`, readOnly: true,
        sourcePath: `${SKILL_DIRS[sk.root].dir}/${sk.path}/SKILL.md`, targetPath: null, detail: sk.description || null,
      });
    }
  } catch (e) {
    snap.warnings.push(`Não consegui ler as skills do pod (agente pausado?): ${e.message}`);
  }
  return snap;
}

export async function syncSkills(ctx) { return listSkills(ctx); }

export async function testEnvironment(ctx) {
  const checks = [];
  try {
    const can = (await kubectl(["auth", "can-i", "create", "statefulsets.apps"])).trim();
    checks.push(can === "yes"
      ? { code: "openclaw_kubernetes_k8s_ok", level: "info", message: `Acesso ao Kubernetes ok (namespace ${NAMESPACE}).` }
      : { code: "openclaw_kubernetes_k8s_denied", level: "error", message: `Sem permissão no namespace ${NAMESPACE}.` });
  } catch (e) {
    checks.push({ code: "openclaw_kubernetes_k8s_error", level: "error", message: `Kubernetes inacessível: ${e.message}` });
  }
  const agentId = ctx.agentId;
  if (agentId && (await exists(resourceName(agentId)))) {
    const port = await nodePort(resourceName(agentId));
    checks.push(port && (await waitHealthy(port, 5_000))
      ? { code: "openclaw_kubernetes_pod_ready", level: "info", message: "Pod OpenClaw do agente rodando." }
      : { code: "openclaw_kubernetes_pod_not_ready", level: "info", message: "Pod OpenClaw do agente existe, mas ainda não respondeu." });
  } else {
    checks.push({ code: "openclaw_kubernetes_pod_by_plugin", level: "info",
      message: "O pod OpenClaw é criado pelo plugin OpenClaw Kubernetes ao finalizar o setup (≈1–2 min)." });
  }
  const status = checks.some((c) => c.level === "error") ? "fail" : checks.some((c) => c.level === "warn") ? "warn" : "pass";
  return { adapterType: ctx.adapterType ?? type, status, checks, testedAt: new Date().toISOString() };
}

export function getConfigSchema() {
  return { fields: [
    { key: "model", label: "Modelo", type: "select", default: "",
      options: [{ value: "", label: "Padrão do plugin" }, ...MODELS.map((m) => ({ value: m.id, label: m.label }))],
      hint: "Vazio = modelo padrão configurado no plugin OpenClaw Kubernetes." },
    { key: "sessionKeyStrategy", label: "Session key strategy", type: "select", default: "issue",
      options: [
        { value: "issue", label: "Issue scoped" },
        { value: "fixed", label: "Fixed (uma sessão só)" },
        { value: "run", label: "Run scoped" },
      ],
      hint: "Issue scoped evita misturar conversas entre tarefas (a memória do OpenClaw no disco é sempre compartilhada)." },
    { key: "timeoutSec", label: "Timeout seconds", type: "number", hint: "Padrão 900." },
    { key: "soul", label: "SOUL.md — persona e tom", type: "textarea",
      hint: "Quem o agente é e como fala. Injetado em toda sessão. Vazio = mantém o SOUL.md atual do pod (o OpenClaw pode evoluí-lo)." },
    { key: "agentsRules", label: "AGENTS.md — regras deste agente", type: "textarea",
      hint: "Como trabalhar: rotinas, fontes de dados, limites. Vai num bloco no fim do AGENTS.md; o resto do arquivo (regras de memória do OpenClaw) fica intacto." },
    { key: "identity", label: "IDENTITY.md — nome e emoji", type: "textarea",
      hint: "Linhas \"- Name: ...\", \"- Emoji: ...\", \"- Vibe: ...\". Vazio = mantém o arquivo atual." },
    { key: "userSeed", label: "USER.md inicial — perfil de quem o agente atende", type: "textarea",
      hint: "Gravado uma única vez; depois o próprio OpenClaw mantém. Limite do OpenClaw: 4.000 caracteres." },
    { key: "reportChanges", label: "Avisar mudanças na memória e nas skills", type: "select", default: "on",
      options: [{ value: "on", label: "Sim: log da execução + comentário na tarefa" }, { value: "off", label: "Não" }],
      hint: "Compara MEMORY.md, USER.md, notas diárias, SOUL/AGENTS/IDENTITY e as skills antes e depois de cada execução." },
    { key: "instructions", label: "Instructions (prompt extra por execução)", type: "textarea",
      hint: "Enviado a cada execução. Prefira SOUL.md/AGENTS.md; use aqui só a ponte com o Paperclip." },
  ] };
}

export function createServerAdapter() {
  return {
    type,
    execute,
    listSkills,
    syncSkills,
    testEnvironment,
    getConfigSchema,
    models,
    agentConfigurationDoc,
    runtimeToolDelivery: "invocation_context",
    supportsLocalAgentJwt: true,
    supportsInstructionsBundle: false,
    requiresMaterializedRuntimeSkills: false,
  };
}
