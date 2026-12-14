// OpenClaw Kubernetes — adapter. O pod persistente do agente é criado/pausado/removido pelo
// plugin "OpenClaw Kubernetes" (ciclo de vida do agente). Aqui só encontramos o pod, entregamos
// o token da execução e delegamos ao adapter oficial openclaw_gateway (WebSocket).
import { execute as gatewayExecute } from "@paperclipai/adapter-openclaw-gateway/server";
import {
  NAMESPACE, TOKEN_DIR, paperclipUrl, str, kubectl, resourceName, readSecretField, nodePort,
  waitHealthy, exists, currentModel, setModel, podExec, approveDevice, deviceIdFromPem, MODELS,
} from "./k8s.js";

export const type = "openclaw_kubernetes";
export const label = "OpenClaw Kubernetes";
export const models = MODELS;

export const agentConfigurationDoc = `# openclaw_kubernetes
OpenClaw num pod persistente por agente no k3s (namespace ${NAMESPACE}).
O plugin "OpenClaw Kubernetes" cria o pod ao finalizar o setup do agente, para ao pausar,
religa ao retomar e remove ao terminar. A chave do modelo fica nas configurações do plugin.
Campos: model (opcional; padrão do plugin), sessionKeyStrategy, timeoutSec, instructions.`;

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

export async function execute(ctx) {
  const log = async (msg) => { try { await ctx.onLog?.("stdout", msg); } catch { /* ignore */ } };
  const config = ctx.config ?? {};
  const target = await resolveTarget(ctx, log);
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
    if (ctx.authToken) {
      try { await podExec(target.name, `rm -f ${tokenFile}`); } catch { /* best effort */ }
    }
  }
}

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
    { key: "instructions", label: "Instructions", type: "textarea" },
  ] };
}

export function createServerAdapter() {
  return {
    type,
    execute,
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
