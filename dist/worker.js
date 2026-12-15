// Plugin "OpenClaw Kubernetes": ciclo de vida do pod OpenClaw de cada agente OpenClaw Kubernetes.
import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import {
  str, resourceName, applyOpenClaw, isReady, exists, scale, podCount, deleteAll, remaining, kubectl, agentSelector, DEFAULT_MODEL,
  labelsFor, selectorFor, envValue,
} from "../k8s.js";
import { readPodState, readPodSkill, readHistoryCommit, LIMITS, syncFiles, historyCommit } from "../oc-pod-files.js";
import { applyEgress, effectiveRules, readEgressEvents, proxyReady, scaleProxy, ALWAYS } from "../egress.js";
import { createHash } from "node:crypto";

const ADAPTER_TYPES = new Set(["openclaw_kubernetes"]);
const versions = new Map(); // agentId -> maior versão vista (cerca de revisão)
let host = null;            // PluginContext recebido no setup

function done(req, status) { return { operationId: req.operationId, version: req.version, status }; }

// Chave: segredo escolhido no plugin (dashboard) OU, se vazio, o Secret compartilhado do cluster
// (openclaw-kubernetes-anthropic, chave ANTHROPIC_API_KEY). Nunca é logada.
const SHARED_SECRET = "openclaw-kubernetes-anthropic";
async function anthropicKey(companyId) {
  const cfg = (await host.config.get(companyId)) || {};
  if (cfg.anthropicApiKey) {
    const key = str(await host.secrets.resolve(cfg.anthropicApiKey, { companyId, configPath: "anthropicApiKey" }));
    if (key) return { key, cfg };
  }
  let b64 = "";
  try { b64 = str(await kubectl(["get", "secret", SHARED_SECRET, "-o", "jsonpath={.data.ANTHROPIC_API_KEY}"])); } catch {}
  const key = b64 ? Buffer.from(b64, "base64").toString("utf8").trim() : "";
  if (!key) throw new Error("OpenClaw Kubernetes: configure a Anthropic API key no plugin (ou o Secret openclaw-kubernetes-anthropic no k3s).");
  return { key, cfg };
}

async function handle(req) {
  const agent = await host.agents.get(req.agentId, req.companyId);
  const name = resourceName(req.agentId);
  const isOpenClaw = ADAPTER_TYPES.has(agent?.adapterType);
  switch (req.phase) {
    case "preparing":
    case "resuming": {
      if (!isOpenClaw) return done(req, "complete");
      // Sempre reaplica: leva chave/modelo atuais ao pod (o checksum no StatefulSet faz o rollout só se mudou).
      const { key, cfg } = await anthropicKey(req.companyId);
      const model = str(agent.adapterConfig?.model) || str(cfg.defaultModel) || DEFAULT_MODEL;
      await applyOpenClaw({ agentId: req.agentId, companyId: req.companyId, anthropicKey: key, model, egress: agent.adapterConfig });
      return done(req, (await isReady(name)) ? "complete" : "pending");
    }
    case "pausing": {
      if (!(await exists(name))) return done(req, "complete");
      await scale(name, 0);
      await scaleProxy(name, 0);
      return done(req, (await podCount(req.agentId)) === 0 ? "complete" : "pending");
    }
    case "cleaning_up": {
      const cfg = await host.config.get(req.companyId).catch(() => ({}));
      if (cfg.keepDataOnTerminate === true) {
        await kubectl(["delete", "statefulset,service,secret,networkpolicy", "-l", agentSelector(req.agentId), "--wait=false", "--ignore-not-found"]);
        const left = (await kubectl(["get", "statefulset,service,secret,networkpolicy,pods", "-l", agentSelector(req.agentId), "-o", "name"])).trim();
        return done(req, left ? "pending" : "complete");
      }
      if ((await remaining(req.agentId)) === 0) return done(req, "complete");
      await deleteAll(req.agentId);
      return done(req, (await remaining(req.agentId)) === 0 ? "complete" : "pending");
    }
    default:
      return done(req, "complete");
  }
}

// Aba "OpenClaw" do agente: só lê o pod de agentes OpenClaw Kubernetes da própria empresa.
async function ocTarget(params) {
  const companyId = str(params?.companyId), agentId = str(params?.agentId);
  if (!companyId || !agentId) throw new Error("companyId e agentId são obrigatórios");
  const agent = await host.agents.get(agentId, companyId);
  if (!agent) throw new Error("agente não encontrado");
  if (!ADAPTER_TYPES.has(agent.adapterType)) return { name: null, agent };
  return { name: resourceName(agentId), agent };
}

// Salvou o agente no dashboard: leva SOUL.md/HERMES.md/USER.md inicial e a rede ao pod na hora,
// sem esperar a próxima execução. Pod parado: o adapter/plugin aplicam ao retomar ou executar.
const applied = new Map(); // agentId -> hash dos campos já aplicados
const APPLY_KEYS = ["soul", "agentsRules", "identity", "userSeed", "egressMode", "egressAllow"];
async function onAgentUpdated(event) {
  const agentId = str(event.entityId), companyId = str(event.companyId);
  if (!agentId || !companyId) return;
  const agent = await host.agents.get(agentId, companyId);
  if (!agent || !ADAPTER_TYPES.has(agent.adapterType)) return;
  const cfg = agent.adapterConfig ?? {};
  const sum = createHash("sha256").update(JSON.stringify(APPLY_KEYS.map((k) => cfg[k] ?? null))).digest("hex");
  if (applied.get(agentId) === sum) return;
  const name = resourceName(agentId);
  if (!(await isReady(name))) return;
  const busy = agent.status === "running";
  await historyCommit(name, "OpenClaw", "Mudanças fora das execuções do Paperclip (antes de salvar no dashboard)").catch(() => {});
  const changed = await syncFiles(name, cfg);
  if (changed.length) await historyCommit(name, "Paperclip", `Dashboard: ${changed.join(", ")} (salvo no Harness/Runtime)`).catch(() => {});
  const net = await applyEgress({ name, labels: labelsFor(agentId, companyId), selector: selectorFor(agentId), config: cfg, allowRollout: !busy });
  if (net.applied) applied.set(agentId, sum);
  host.logger.info(`openclaw-kubernetes: salvo no dashboard aplicado em ${name}: ${changed.join(", ") || "arquivos sem mudança"}; rede ${net.mode}${net.pendingMode ? " (modo fica para a próxima execução)" : ""}`);
}

function registerData(ctx) {
  ctx.data.register("openclaw-state", async (params) => {
    const { name, agent } = await ocTarget(params);
    if (!name) return { supported: false, adapterType: agent.adapterType };
    if (!(await isReady(name))) return { supported: true, running: false };
    const cfg = agent.adapterConfig ?? {};
    return { supported: true, running: true, limits: LIMITS, ...(await readPodState(name)),
      configured: { soul: str(cfg.soul), identity: str(cfg.identity), agentsRules: str(cfg.agentsRules) } };
  });
  ctx.data.register("openclaw-egress", async (params) => {
    const { name, agent } = await ocTarget(params);
    if (!name) throw new Error("agente não é OpenClaw Kubernetes");
    const { mode, rules, invalid } = effectiveRules(agent.adapterConfig ?? {});
    const restricted = Boolean(await envValue(name, "HTTPS_PROXY"));
    const ready = restricted && (await proxyReady(name));
    let events = [];
    if (ready) { try { events = await readEgressEvents(name, 400); } catch { /* proxy reiniciando */ } }
    return { mode, effective: restricted ? "restricted" : "open", proxyReady: ready, always: ALWAYS.length,
      rules: rules.map((r, i) => ({ kind: r.kind, value: r.value, port: r.port, fixed: i < ALWAYS.length, note: r.note ?? "" })),
      invalid, events };
  });
  ctx.data.register("openclaw-skill", async (params) => {
    const { name } = await ocTarget(params);
    if (!name) throw new Error("agente não é OpenClaw Kubernetes");
    return { path: str(params.path), content: await readPodSkill(name, params.root, str(params.path)) };
  });
  ctx.data.register("openclaw-commit", async (params) => {
    const { name } = await ocTarget(params);
    if (!name) throw new Error("agente não é OpenClaw Kubernetes");
    return { hash: str(params.hash), patch: await readHistoryCommit(name, str(params.hash)) };
  });
}

const plugin = definePlugin({
  async setup(ctx) {
    host = ctx;
    registerData(ctx);
    ctx.events.on("agent.updated", async (event) => {
      try { await onAgentUpdated(event); } catch (e) { ctx.logger.error(`openclaw-kubernetes: aplicar ao salvar falhou: ${e.message}`); }
    });
    ctx.logger.info("openclaw-kubernetes: plugin pronto");
  },
  async onHealth() {
    try {
      const can = (await kubectl(["auth", "can-i", "create", "statefulsets.apps"])).trim();
      return can === "yes" ? { status: "ok", message: "k3s acessível" } : { status: "degraded", message: "sem permissão no namespace" };
    } catch (e) {
      return { status: "degraded", message: `k3s inacessível: ${e.message}` };
    }
  },
  async onAgentLifecycle(req) {
    const seen = versions.get(req.agentId) ?? -1;
    if (req.version < seen) throw new Error("pedido de ciclo de vida desatualizado");
    versions.set(req.agentId, req.version);
    try {
      return await handle(req);
    } catch (e) {
      host?.logger.error(`ciclo de vida ${req.phase} falhou para ${req.agentId}: ${e.message}`);
      throw e;
    }
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
