// Saída para a internet de cada agente, controlada pelo dashboard (Harness/Runtime):
//   open      = qualquer site HTTPS (comportamento anterior);
//   allowlist = só a Anthropic + a lista do agente;
//   blocked   = só a Anthropic.
// Nos modos restritos o pod do agente não fala com a internet nem com o DNS: só com um proxy próprio
// (StatefulSet <nome>-egress) e com o Paperclip. O proxy libera CONNECT apenas para os hosts da lista
// e registra cada tentativa. Usado pelo adapter (index.js) e pelo plugin (dist/worker.js).
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { kubectl, IMAGE, str, PRIVATE_V4, paperclipUrl, envValue, setEnv, unsetEnv } from "./k8s.js";
import { applyObjects } from "./k8s.js";

export const PROXY_PORT = 3128;
export const MODES = ["open", "allowlist", "blocked"];
export const ALWAYS = [{ kind: "exact", value: "api.anthropic.com", port: 443, note: "modelo (Anthropic)" }];
const PROXY_PY = readFileSync(new URL("./egress-proxy.py", import.meta.url), "utf8");
const PROXY_PYTHON = "/usr/bin/python3";
const PROXY_ENV_KEYS = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY"];

const sha = (s) => createHash("sha256").update(s).digest("hex");
export const proxyName = (name) => `${name}-egress`;
export function egressMode(config) { const m = str(config?.egressMode); return MODES.includes(m) ? m : "open"; }

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
function validDomain(d) { const p = d.split("."); return p.length >= 2 && p.every((x) => LABEL.test(x)) && !/^\d+$/.test(p.at(-1)); }
function validIp(ip) { const p = ip.split("."); return p.length === 4 && p.every((x) => /^\d{1,3}$/.test(x) && Number(x) <= 255); }

// Uma regra por linha: dominio.com, *.dominio.com, 1.2.3.4, 10.0.0.0/24, com :porta opcional (padrão 443).
// "#" começa comentário. URLs coladas (https://x.com/caminho) viram só o host.
export function parseAllow(text) {
  const rules = [], invalid = [];
  for (const line of String(text ?? "").split("\n")) {
    const raw = line.replace(/#.*/, "").trim();
    if (!raw) continue;
    const s = raw.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    const ip = s.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?(?::(\d{1,5}))?\/?$/);
    if (ip) {
      const prefix = ip[2] === undefined ? 32 : Number(ip[2]);
      const port = ip[3] === undefined ? 443 : Number(ip[3]);
      if (validIp(ip[1]) && prefix <= 32 && port >= 1 && port <= 65535) rules.push({ kind: "cidr", value: `${ip[1]}/${prefix}`, port, raw });
      else invalid.push(raw);
      continue;
    }
    const m = s.replace(/[/?#].*$/, "").match(/^(\*\.|\.)?([a-z0-9.-]+?)(?::(\d{1,5}))?$/);
    const port = m?.[3] === undefined ? 443 : Number(m[3]);
    if (m && validDomain(m[2]) && port >= 1 && port <= 65535) rules.push({ kind: m[1] ? "suffix" : "exact", value: m[2], port, raw });
    else invalid.push(raw);
  }
  return { rules, invalid };
}

export function effectiveRules(config) {
  const mode = egressMode(config);
  const parsed = mode === "allowlist" ? parseAllow(config?.egressAllow) : { rules: [], invalid: [] };
  return { mode, rules: [...ALWAYS, ...parsed.rules], invalid: parsed.invalid };
}

const allowFile = (rules) => rules.map((r) => `${r.kind} ${r.value} ${r.port}`).join("\n") + "\n";

// Regras de saída do pod do agente (NetworkPolicy). Ingress continua vazio em todos os modos.
export function agentEgressRules(mode, pc, selector) {
  const paperclip = { to: [{ ipBlock: { cidr: `${pc.host}/32` } }], ports: [{ protocol: "TCP", port: pc.port }] };
  if (mode === "open") {
    return [
      { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
               podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
        ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] },
      { to: [{ ipBlock: { cidr: "0.0.0.0/0", except: PRIVATE_V4 } }], ports: [{ protocol: "TCP", port: 443 }] },
      paperclip,
    ];
  }
  // Sem DNS: o proxy resolve os nomes. Isso também fecha o DNS como canal de vazamento.
  return [{ to: [{ podSelector: { matchLabels: proxySelector(selector) } }], ports: [{ protocol: "TCP", port: PROXY_PORT }] }, paperclip];
}

// Variáveis de proxy do container do agente (vazio no modo open).
export function proxyEnv(mode, proxyIp, pc) {
  if (mode === "open" || !proxyIp) return [];
  const url = `http://${proxyIp}:${PROXY_PORT}`;
  const no = `${pc.host},127.0.0.1,localhost`;
  // NODE_USE_ENV_PROXY: o Node (fetch/http) do OpenClaw passa a respeitar HTTPS_PROXY/NO_PROXY.
  return [["HTTPS_PROXY", url], ["HTTP_PROXY", url], ["https_proxy", url], ["http_proxy", url], ["NO_PROXY", no], ["no_proxy", no], ["NODE_USE_ENV_PROXY", "1"]]
    .map(([name, value]) => ({ name, value }));
}

function proxySelector(selector) { return { ...selector, "app.kubernetes.io/name": "openclaw-egress" }; }

function proxyManifests({ name, labels, selector, rules, replicas }) {
  const pname = proxyName(name);
  const plabels = { ...labels, "app.kubernetes.io/name": "openclaw-egress" };
  const psel = proxySelector(selector);
  const ports = [...new Set(rules.filter((r) => r.kind !== "cidr").map((r) => r.port))].sort((a, b) => a - b);
  const egress = [
    { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
             podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
      ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] },
  ];
  if (ports.length) egress.push({ to: [{ ipBlock: { cidr: "0.0.0.0/0", except: PRIVATE_V4 } }], ports: ports.map((port) => ({ protocol: "TCP", port })) });
  for (const r of rules.filter((x) => x.kind === "cidr")) egress.push({ to: [{ ipBlock: { cidr: r.value } }], ports: [{ protocol: "TCP", port: r.port }] });
  return { apiVersion: "v1", kind: "List", items: [
    { apiVersion: "v1", kind: "Secret", metadata: { name: pname, labels: plabels }, type: "Opaque",
      stringData: { "proxy.py": PROXY_PY, "allow.txt": allowFile(rules) } },
    { apiVersion: "v1", kind: "Service", metadata: { name: pname, labels: plabels },
      spec: { type: "ClusterIP", selector: psel, ports: [{ name: "proxy", port: PROXY_PORT, targetPort: PROXY_PORT }] } },
    { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: pname, labels: plabels },
      spec: { podSelector: { matchLabels: psel }, policyTypes: ["Ingress", "Egress"],
        ingress: [{ from: [{ podSelector: { matchLabels: selector } }], ports: [{ protocol: "TCP", port: PROXY_PORT }] }],
        egress } },
    { apiVersion: "apps/v1", kind: "StatefulSet", metadata: { name: pname, labels: plabels },
      spec: { replicas, serviceName: pname, selector: { matchLabels: psel },
        template: {
          metadata: { labels: plabels, annotations: { "openclaw-kubernetes.arretadobit.com/proxy-checksum": sha(PROXY_PY).slice(0, 16) } },
          spec: {
            automountServiceAccountToken: false, enableServiceLinks: false, terminationGracePeriodSeconds: 5,
            securityContext: { runAsNonRoot: true, runAsUser: 10000, runAsGroup: 10000, seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "proxy", image: IMAGE, imagePullPolicy: "IfNotPresent",
              command: [PROXY_PYTHON, "-u", "/etc/egress/proxy.py"],
              ports: [{ containerPort: PROXY_PORT, name: "proxy" }],
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { cpu: "500m", memory: "128Mi" } },
              readinessProbe: { tcpSocket: { port: PROXY_PORT }, periodSeconds: 5 },
              volumeMounts: [{ name: "config", mountPath: "/etc/egress", readOnly: true }, { name: "tmp", mountPath: "/tmp" }],
            }],
            volumes: [{ name: "config", secret: { secretName: pname } }, { name: "tmp", emptyDir: { sizeLimit: "16Mi" } }],
          },
        } } },
  ] };
}

// Cria/atualiza o proxy do agente e devolve o IP do Service (o pod do agente não tem DNS no modo restrito).
export async function ensureProxy({ name, labels, selector, rules, replicas = 1 }) {
  await applyObjects(proxyManifests({ name, labels, selector, rules, replicas }));
  const ip = (await kubectl(["get", "service", proxyName(name), "-o", "jsonpath={.spec.clusterIP}"])).trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error(`proxy de saída sem IP (${ip})`);
  return ip;
}

export async function removeProxy(name) {
  const p = proxyName(name);
  await kubectl(["delete", `statefulset/${p}`, `service/${p}`, `secret/${p}`, `networkpolicy/${p}`, "--ignore-not-found", "--wait=false"]);
}

export async function scaleProxy(name, replicas) {
  try { await kubectl(["scale", `statefulset/${proxyName(name)}`, `--replicas=${replicas}`]); } catch { /* sem proxy */ }
}

function proxyExec(name, script, input) {
  return kubectl(["exec", "-i", `${proxyName(name)}-0`, "-c", "proxy", "--", "/bin/sh", "-c", script], input);
}

// Aplica a lista na hora (sem reiniciar nada). O Secret também é atualizado: vale após reinícios.
export async function pushAllow(name, rules) {
  await proxyExec(name, "set -e; mkdir -p /tmp/egress; cat > /tmp/egress/allow.txt.new; mv -f /tmp/egress/allow.txt.new /tmp/egress/allow.txt", allowFile(rules));
}

// Últimas tentativas registradas pelo proxy (mais recentes primeiro).
export async function readEgressEvents(name, n = 300) {
  const out = await proxyExec(name, `tail -n ${Math.max(1, Math.min(2000, n | 0))} /tmp/egress/events.log 2>/dev/null || true`);
  return out.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e && e.host !== undefined).reverse();
}

export async function proxyReady(name) {
  try { return (await kubectl(["get", "statefulset", proxyName(name), "-o", "jsonpath={.status.readyReplicas}"])).trim() === "1"; }
  catch { return false; }
}

// Leva o modo e a lista do dashboard ao k3s para um pod que já existe (adapter antes da execução e plugin
// ao salvar no dashboard). allowRollout=false: não troca o modo agora (reiniciaria o pod no meio de uma
// execução); só atualiza a lista. Devolve { mode, applied, pendingMode }.
export async function applyEgress({ name, labels, selector, config, allowRollout = true, log = async () => {} }) {
  const { mode, rules } = effectiveRules(config);
  const pc = await paperclipUrl();
  const current = (await envValue(name, "HTTPS_PROXY")) ? "restricted" : "open";
  const wanted = mode === "open" ? "open" : "restricted";
  if (current !== wanted && !allowRollout) {
    // Trocar o modo reinicia o pod: fica para a próxima execução. Se já está restrito, a lista nova vale já.
    if (current === "restricted") {
      await ensureProxy({ name, labels, selector, rules });
      await pushAllow(name, rules).catch(() => {});
    }
    return { mode, applied: false, pendingMode: true };
  }
  if (wanted === "restricted") {
    const ip = await ensureProxy({ name, labels, selector, rules });
    await kubectl(["rollout", "status", `statefulset/${proxyName(name)}`, "--timeout=120s"]);
    await pushAllow(name, rules).catch(() => {});
    await kubectl(["apply", "-f", "-"], JSON.stringify(agentPolicy({ name, labels, selector, mode, pc })));
    const env = proxyEnv(mode, ip, pc);
    const differs = [];
    for (const e of env) if ((await envValue(name, e.name)) !== e.value) differs.push(`${e.name}=${e.value}`);
    if (differs.length) {
      await log(`[openclaw-kubernetes] saída para a internet: ${mode === "blocked" ? "bloqueada (só Anthropic)" : "só a lista"}; reiniciando o pod\n`);
      await setEnv(name, differs);
      await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
    }
  } else {
    await kubectl(["apply", "-f", "-"], JSON.stringify(agentPolicy({ name, labels, selector, mode, pc })));
    if (current === "restricted") {
      await log("[openclaw-kubernetes] saída para a internet: liberada; reiniciando o pod\n");
      await unsetEnv(name, PROXY_ENV_KEYS);
      await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
    }
    await removeProxy(name);
  }
  return { mode, applied: true, pendingMode: false };
}

export function agentPolicy({ name, labels, selector, mode, pc }) {
  return { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, labels },
    spec: { podSelector: { matchLabels: selector }, policyTypes: ["Ingress", "Egress"],
      // Ingress vazio: só o próprio node (Paperclip em 127.0.0.1 e as probes do kubelet) alcança a API.
      ingress: [], egress: agentEgressRules(mode, pc, selector) } };
}
