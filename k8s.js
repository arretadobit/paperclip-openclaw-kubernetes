// Código compartilhado (adapter + plugin): recursos do OpenClaw no k3s via kubectl.
import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentPolicy, proxyEnv, effectiveRules, ensureProxy, removeProxy, pushAllow } from "./egress.js";

export const NAMESPACE = process.env.PAPERCLIP_OPENCLAW_K8S_NAMESPACE || "openclaw-kubernetes";
export const KUBECONFIG = process.env.PAPERCLIP_OPENCLAW_K8S_KUBECONFIG || join(homedir(), ".paperclip", "openclaw-kubernetes", "kubeconfig");
export const KUBECTL = process.env.PAPERCLIP_OPENCLAW_K8S_KUBECTL || "/usr/local/bin/kubectl";
export const IMAGE = process.env.PAPERCLIP_OPENCLAW_K8S_IMAGE
  || "ghcr.io/openclaw/openclaw@sha256:83932ec7d86b351263a7670bc2bb15614afbbefcfde7d77dc8189e481ab73e22"; // 2026.12.10
export const PORT = 18789;
export const DEFAULT_MODEL = "claude-sonnet-5-5";
// Modelos Anthropic oferecidos nas listas do dashboard (wizard, agente e plugin).
export const MODELS = [
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
];
// Pasta (no PVC) onde o token da execução é entregue ao OpenClaw. Fica dentro do workspace do agente.
export const TOKEN_DIR = "/home/node/.openclaw/workspace/.paperclip/runs";

// URL do Paperclip vista de dentro dos pods (host precisa ser IP: vira ipBlock na NetworkPolicy). Obrigatória.
// Ordem: env PAPERCLIP_OPENCLAW_K8S_PAPERCLIP_URL (processo do servidor) -> ConfigMap openclaw-kubernetes-config, chave paperclipUrl
// (o worker do plugin não herda o env do serviço, então o ConfigMap é a fonte comum).
export const CONFIGMAP = "openclaw-kubernetes-config";
export async function paperclipUrl() {
  let raw = str(process.env.PAPERCLIP_OPENCLAW_K8S_PAPERCLIP_URL);
  if (!raw) {
    try { raw = str(await kubectl(["get", "configmap", CONFIGMAP, "-o", "jsonpath={.data.paperclipUrl}"])); } catch {}
  }
  raw = raw.replace(/\/+$/, "");
  if (!raw) throw new Error(`OpenClaw Kubernetes: defina paperclipUrl no ConfigMap ${CONFIGMAP} (ex.: http://<ip-do-servidor>:3100).`);
  const u = new URL(raw);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname)) throw new Error("OpenClaw Kubernetes: paperclipUrl precisa usar IP (NetworkPolicy).");
  return { url: raw, host: u.hostname, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)) };
}

export const PRIVATE_V4 = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "127.0.0.0/8"];

export function str(v) { return typeof v === "string" ? v.trim() : ""; }

export function kubectl(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(KUBECTL, ["--kubeconfig", KUBECONFIG, "-n", NAMESPACE, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else {
        const msg = err.split("\n").filter((l) => l && !l.includes("level=warning")).join(" ").slice(0, 400);
        reject(new Error(`kubectl ${args[0]} falhou (${code}): ${msg}`));
      }
    });
    child.stdin.end(input ?? "");
  });
}

const FIELD_MANAGER = "openclaw-kubernetes";
// Secrets vão por server-side apply com "data" em base64: o apply comum guarda uma cópia do objeto inteiro
// (valores incluídos) na anotação last-applied-configuration, que aparece em describe/get -o yaml.
// O resto continua no apply comum. Também apaga cópias deixadas por versões anteriores.
const LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration";
export async function applyObjects(obj) {
  const items = obj?.kind === "List" ? obj.items : [obj];
  const secrets = items.filter((i) => i.kind === "Secret"), rest = items.filter((i) => i.kind !== "Secret");
  for (const s of secrets) {
    const data = { ...(s.data ?? {}) };
    for (const [k, v] of Object.entries(s.stringData ?? {})) data[k] = Buffer.from(String(v), "utf8").toString("base64");
    const { stringData, ...clean } = s;
    const annotations = { ...(clean.metadata?.annotations ?? {}) };
    delete annotations[LAST_APPLIED];
    await kubectl(["apply", "--server-side", "--force-conflicts", `--field-manager=${FIELD_MANAGER}`, "-f", "-"],
      JSON.stringify({ ...clean, metadata: { ...clean.metadata, annotations }, data }));
    await kubectl(["annotate", "secret", s.metadata.name, `${LAST_APPLIED}-`]).catch(() => {});
  }
  if (rest.length) await kubectl(["apply", "-f", "-"], JSON.stringify(obj?.kind === "List" ? { ...obj, items: rest } : rest[0]));
}

export function resourceName(agentId) {
  return `openclaw-${String(agentId).replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 12)}`;
}
export function agentSelector(agentId) { return `paperclip.ing/agent-id=${agentId}`; }

export function labelsFor(agentId, companyId) {
  return {
    "app.kubernetes.io/name": "openclaw",
    "app.kubernetes.io/managed-by": "openclaw-kubernetes",
    "paperclip.ing/agent-id": String(agentId),
    "paperclip.ing/company-id": String(companyId),
  };
}

// Config do gateway, reescrita a cada start a partir do env (modelo vem do plugin/agente).
// bind lan: o Service (NodePort) precisa alcançar a porta; a NetworkPolicy só deixa o próprio node entrar.
const INIT = [
  "set -eu",
  "mkdir -p /home/node/.openclaw/workspace",
  `cat > /home/node/.openclaw/openclaw.json <<EOF
{
  "gateway": { "mode": "local", "bind": "lan", "port": ${PORT}, "auth": { "mode": "token" }, "controlUi": { "enabled": false } },
  "agents": { "defaults": { "workspace": "~/.openclaw/workspace", "model": { "primary": "anthropic/\${OPENCLAW_MODEL}" } } },
  "cron": { "enabled": false }
}
EOF`,
  "chmod 600 /home/node/.openclaw/openclaw.json",
  // fsGroup deixa o emptyDir sem sticky bit: /tmp aponta para um filho sticky (receita oficial do OpenClaw).
  "mkdir -p /tmp-volume/gateway-tmp && chmod 1777 /tmp-volume/gateway-tmp",
].join("\n");

const probe = (path, field) => ["node", "-e",
  `require('http').get('http://127.0.0.1:${PORT}${path}', r => { let b = ''; r.on('data', d => b += d); r.on('end', () => { try { process.exit(r.statusCode < 400 && JSON.parse(b).${field} === true ? 0 : 1); } catch { process.exit(1); } }); }).on('error', () => process.exit(1))`];

export function selectorFor(agentId) { return { "app.kubernetes.io/name": "openclaw", "paperclip.ing/agent-id": String(agentId) }; }

function manifests({ name, agentId, companyId, gatewayToken, devicePem, anthropicKey, model, replicas, pc, mode, proxyIp }) {
  const labels = labelsFor(agentId, companyId);
  const selector = selectorFor(agentId);
  const checksum = createHash("sha256").update(`${anthropicKey}\n${gatewayToken}\n${model}`).digest("hex").slice(0, 16);
  const home = { name: "home", mountPath: "/home/node/.openclaw" };
  const secretEnv = (env, key) => ({ name: env, valueFrom: { secretKeyRef: { name, key } } });
  return { apiVersion: "v1", kind: "List", items: [
    { apiVersion: "v1", kind: "Secret", metadata: { name, labels }, type: "Opaque",
      stringData: { OPENCLAW_GATEWAY_TOKEN: gatewayToken, ANTHROPIC_API_KEY: anthropicKey, DEVICE_PRIVATE_KEY_PEM: devicePem } },
    { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name, labels },
      spec: { accessModes: ["ReadWriteOnce"], storageClassName: "local-path", resources: { requests: { storage: "5Gi" } } } },
    // externalTrafficPolicy Local preserva o IP de origem: a NetworkPolicy abaixo barra outros hosts e pods.
    { apiVersion: "v1", kind: "Service", metadata: { name, labels },
      spec: { type: "NodePort", externalTrafficPolicy: "Local", selector, ports: [{ name: "gateway", port: PORT, targetPort: PORT }] } },
    agentPolicy({ name, labels, selector, mode, pc }),
    { apiVersion: "apps/v1", kind: "StatefulSet", metadata: { name, labels },
      spec: { replicas, serviceName: name, selector: { matchLabels: selector },
        persistentVolumeClaimRetentionPolicy: { whenDeleted: "Retain", whenScaled: "Retain" },
        template: {
          metadata: { labels, annotations: { "openclaw-kubernetes.arretadobit.com/config-checksum": checksum } },
          spec: {
            automountServiceAccountToken: false, enableServiceLinks: false,
            terminationGracePeriodSeconds: 30,
            securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000,
              fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" } },
            initContainers: [{
              name: "init-config", image: IMAGE, imagePullPolicy: "IfNotPresent",
              command: ["/bin/sh", "-c", INIT],
              env: [{ name: "OPENCLAW_MODEL", value: model }],
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "50m", memory: "32Mi" }, limits: { cpu: "200m", memory: "128Mi" } },
              volumeMounts: [home, { name: "tmp", mountPath: "/tmp-volume" }],
            }],
            containers: [{
              name: "openclaw", image: IMAGE, imagePullPolicy: "IfNotPresent",
              command: ["node", "/app/dist/index.js", "gateway", "run"],
              env: [
                { name: "HOME", value: "/home/node" },
                { name: "OPENCLAW_CONFIG_DIR", value: "/home/node/.openclaw" },
                { name: "XDG_CACHE_HOME", value: "/home/node/.openclaw/.cache" },
                { name: "NODE_ENV", value: "production" },
                { name: "OPENCLAW_MODEL", value: model },
                secretEnv("OPENCLAW_GATEWAY_TOKEN", "OPENCLAW_GATEWAY_TOKEN"),
                secretEnv("ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"),
                ...proxyEnv(mode, proxyIp, pc),
              ],
              ports: [{ containerPort: PORT, name: "gateway" }],
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "250m", memory: "768Mi" }, limits: { cpu: "2", memory: "2Gi" } },
              startupProbe: { exec: { command: probe("/readyz", "ready") }, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 30 },
              readinessProbe: { exec: { command: probe("/readyz", "ready") }, periodSeconds: 10, timeoutSeconds: 5 },
              livenessProbe: { exec: { command: probe("/healthz", "ok") }, periodSeconds: 30, timeoutSeconds: 10 },
              volumeMounts: [home, { name: "tmp", mountPath: "/tmp", subPath: "gateway-tmp" }],
            }],
            volumes: [{ name: "home", persistentVolumeClaim: { claimName: name } }, { name: "tmp", emptyDir: {} }],
          },
        } } },
  ] };
}

export async function readSecretField(name, key) {
  try {
    const out = await kubectl(["get", "secret", name, "-o", `jsonpath={.data.${key}}`]);
    const v = Buffer.from(out.trim(), "base64").toString("utf8");
    return v || null;
  } catch { return null; }
}

function newDevicePem() {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" });
}

// Mesmo cálculo do adapter openclaw_gateway: sha256 da chave pública Ed25519 crua (32 bytes).
export function deviceIdFromPem(pem) {
  const raw = createPublicKey(createPrivateKey(pem)).export({ type: "spki", format: "der" }).subarray(-32);
  return createHash("sha256").update(raw).digest("hex");
}

// Cria/atualiza todos os recursos do agente (replicas 1). Não espera.
export async function applyOpenClaw({ agentId, companyId, anthropicKey, model, egress }) {
  if (!anthropicKey) throw new Error("OpenClaw Kubernetes: chave Anthropic não configurada.");
  if (/[\r\n]/.test(anthropicKey)) throw new Error("OpenClaw Kubernetes: a chave Anthropic contém quebra de linha.");
  model = str(model) || DEFAULT_MODEL;
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error(`OpenClaw Kubernetes: modelo inválido: ${model}`);
  const name = resourceName(agentId);
  const pc = await paperclipUrl();
  const gatewayToken = (await readSecretField(name, "OPENCLAW_GATEWAY_TOKEN")) || randomBytes(32).toString("hex");
  const devicePem = (await readSecretField(name, "DEVICE_PRIVATE_KEY_PEM")) || newDevicePem();
  const { mode, rules } = effectiveRules(egress);
  const proxyIp = mode === "open" ? null
    : await ensureProxy({ name, labels: labelsFor(agentId, companyId), selector: selectorFor(agentId), rules });
  await applyObjects(manifests({
    name, agentId, companyId, gatewayToken, devicePem, anthropicKey, model, replicas: 1, pc, mode, proxyIp }));
  if (mode === "open") {
    if (await envValue(name, "HTTPS_PROXY")) await unsetEnv(name, ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY"]);
    await removeProxy(name);
  } else {
    await pushAllow(name, rules).catch(() => {});
  }
  return name;
}

export async function nodePort(name) {
  try {
    const p = (await kubectl(["get", "service", name, "-o", "jsonpath={.spec.ports[0].nodePort}"])).trim();
    return /^\d+$/.test(p) ? p : null;
  } catch { return null; }
}

export async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return false;
    return (await r.json())?.ready === true;
  } catch { return false; }
}

export async function isReady(name) {
  try {
    const r = (await kubectl(["get", "statefulset", name, "-o", "jsonpath={.status.readyReplicas}"])).trim();
    if (r !== "1") return false;
  } catch { return false; }
  const port = await nodePort(name);
  return port ? healthy(port) : false;
}

export async function waitHealthy(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await healthy(port)) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

export function podExec(name, script, input) {
  return kubectl(["exec", "-i", `${name}-0`, "-c", "openclaw", "--", "/bin/sh", "-c", script], input);
}

// Aprova, por dentro do pod (loopback), o pedido de pareamento pendente deste dispositivo — só ele.
export async function approveDevice(name, deviceId) {
  const cli = "node /app/dist/index.js devices";
  const auth = `--json --url ws://127.0.0.1:${PORT} --token "$OPENCLAW_GATEWAY_TOKEN"`;
  const list = JSON.parse(await podExec(name, `${cli} list ${auth}`));
  if ((list.paired || []).some((d) => d.deviceId === deviceId)) return "already";
  const req = (list.pending || []).find((d) => d.deviceId === deviceId);
  if (!req) return "none";
  if (!/^[A-Za-z0-9-]+$/.test(req.requestId)) throw new Error("OpenClaw Kubernetes: requestId inesperado");
  await podExec(name, `${cli} approve ${req.requestId} ${auth} >/dev/null`);
  return "approved";
}

export async function exists(name) {
  try { await kubectl(["get", "statefulset", name, "-o", "name"]); return true; } catch { return false; }
}

export async function scale(name, replicas) {
  await kubectl(["scale", `statefulset/${name}`, `--replicas=${replicas}`]);
}

export async function podCount(agentId) {
  const out = await kubectl(["get", "pods", "-l", agentSelector(agentId), "-o", "name"]);
  return out.split("\n").filter(Boolean).length;
}

export async function envValue(name, key) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`variável inválida: ${key}`);
  try {
    return (await kubectl(["get", "statefulset", name, "-o",
      `jsonpath={.spec.template.spec.containers[0].env[?(@.name=="${key}")].value}`])).trim();
  } catch { return ""; }
}

export async function setEnv(name, pairs) {
  await kubectl(["set", "env", `statefulset/${name}`, "-c", "openclaw", ...pairs]);
}

export async function unsetEnv(name, keys) {
  for (const k of keys) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`variável inválida: ${k}`);
  await kubectl(["set", "env", `statefulset/${name}`, "-c", "openclaw", ...keys.map((k) => `${k}-`)]);
}

export async function currentModel(name) {
  try {
    return (await kubectl(["get", "statefulset", name, "-o",
      "jsonpath={.spec.template.spec.containers[0].env[?(@.name==\"OPENCLAW_MODEL\")].value}"])).trim();
  } catch { return ""; }
}

export async function setModel(name, model) {
  await kubectl(["set", "env", `statefulset/${name}`, "-c", "openclaw,init-config", `OPENCLAW_MODEL=${model}`]);
}

export async function deleteAll(agentId) {
  await kubectl(["delete", "statefulset,service,secret,networkpolicy,persistentvolumeclaim",
    "-l", agentSelector(agentId), "--wait=false", "--ignore-not-found"]);
}

export async function remaining(agentId) {
  const out = await kubectl(["get", "statefulset,service,secret,networkpolicy,persistentvolumeclaim,pods",
    "-l", agentSelector(agentId), "-o", "name"]);
  return out.split("\n").filter(Boolean).length;
}
