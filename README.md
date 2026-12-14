# paperclip-openclaw-kubernetes

Made by [arretadobit.com](https://arretadobit.com)

Run [OpenClaw](https://github.com/openclaw/openclaw) in Kubernetes, one isolated, persistent pod per
[Paperclip](https://github.com/paperclipai/paperclip) agent, fully managed from the Paperclip dashboard.

> **Experimental.** Tested with Paperclip 2026.1207.0 (no core patches) on k3s, image `ghcr.io/openclaw/openclaw` 2026.12.10.
> Paperclip's plugin API is alpha: test every Paperclip upgrade before rolling it out.
>
> Community project. Not affiliated with OpenClaw or Paperclip.

One package, two roles:
- **Adapter** "OpenClaw Kubernetes" (type id `openclaw_kubernetes`): wraps Paperclip's built-in OpenClaw Gateway adapter and finds the agent's pod.
- **Lifecycle plugin** "OpenClaw Kubernetes" (plugin id `arretadobit.openclaw-kubernetes`): creates, pauses, resumes and deletes the pod as the agent changes state.

Sister project: [paperclip-hermes-kubernetes](https://github.com/arretadobit/paperclip-hermes-kubernetes), same idea for Hermes Agent.

## What it does

| Paperclip dashboard | Kubernetes |
|---|---|
| New Agent → OpenClaw Kubernetes → Finish setup | Secret, PVC, NodePort Service, NetworkPolicy and StatefulSet are created; the agent is ready when the gateway answers `/readyz` (about 1 min) |
| Assign a task | The adapter talks to the OpenClaw gateway over WebSocket and drops the run-scoped Paperclip JWT into the pod as a 0600 file (removed after the run); OpenClaw comments and closes the task itself |
| Pause / Resume | StatefulSet scaled to 0 / 1. OpenClaw's state lives on the PVC and survives |
| Terminate | Everything is deleted (keep the PVC with the plugin option `keepDataOnTerminate`) |

**Device pairing, handled for you.** OpenClaw only gives full access to paired devices. Each agent gets its own device key
(kept in the agent's Secret). On the very first run the gateway asks for pairing; the adapter approves that one device from
inside the pod and retries. No pairing prompts after that.

Pod hardening: non-root (UID 1000), read-only root filesystem, no capabilities, namespace enforces Pod Security `restricted`,
the gateway's web UI is off. The NetworkPolicy allows only DNS, HTTPS to public addresses and the Paperclip API port out, and
nothing in except the node itself (Paperclip on `127.0.0.1` and kubelet probes): the NodePort uses `externalTrafficPolicy: Local`,
so other hosts and other pods are blocked.

## Requirements
- Paperclip running on the same host as a Kubernetes node (the adapter talks to the pod via `ws://127.0.0.1:<NodePort>`).
  Tested with kube-proxy in iptables mode.
- `kubectl` on the Paperclip host (`/usr/local/bin/kubectl`, or set `PAPERCLIP_OPENCLAW_K8S_KUBECTL`).
- Pods must reach the Paperclip API (e.g. a firewall rule allowing the pod CIDR to the Paperclip port).
- An Anthropic API key. Each pod uses around 1 GB of RAM.

## Install (from npm, nothing to build)
Package: [`@arretadobit/paperclip-openclaw-kubernetes`](https://www.npmjs.com/package/@arretadobit/paperclip-openclaw-kubernetes).
Run the shell steps on the Paperclip host, with cluster-admin `kubectl`.

**1. Cluster objects** (namespace, ServiceAccount, RBAC, ConfigMap). Use the Paperclip host IP as seen from pods; it must be an IP,
because it becomes the NetworkPolicy egress rule:
```sh
PAPERCLIP_IP=10.0.0.5   # your Paperclip host
curl -fsSL https://unpkg.com/@arretadobit/paperclip-openclaw-kubernetes/k8s/base.yaml \
  | sed "s#http://PAPERCLIP_IP:3100#http://${PAPERCLIP_IP}:3100#" | kubectl apply -f -
```

**2. Kubeconfig** for the plugin, owned by the user that runs Paperclip (here `paperclip`):
```sh
NS=openclaw-kubernetes; DIR=/home/paperclip/.paperclip/openclaw-kubernetes
TOKEN=$(kubectl -n $NS get secret openclaw-kubernetes-token -o jsonpath='{.data.token}' | base64 -d)
CA=$(kubectl -n $NS get secret openclaw-kubernetes-token -o jsonpath='{.data.ca\.crt}')
SERVER=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
sudo -u paperclip mkdir -p $DIR
sudo -u paperclip tee $DIR/kubeconfig >/dev/null <<KCFG
apiVersion: v1
kind: Config
clusters: [{name: k8s, cluster: {server: $SERVER, certificate-authority-data: $CA}}]
users: [{name: openclaw-kubernetes, user: {token: $TOKEN}}]
contexts: [{name: openclaw-kubernetes, context: {cluster: k8s, user: openclaw-kubernetes, namespace: $NS}}]
current-context: openclaw-kubernetes
KCFG
sudo chmod 600 $DIR/kubeconfig; unset TOKEN CA
```

**3. Plugin:** Settings → System plugins → Install system plugin → `@arretadobit/paperclip-openclaw-kubernetes`.

**4. Adapter:** Settings → Adapters → Install Adapter → npm package → `@arretadobit/paperclip-openclaw-kubernetes`.

**5. Anthropic key**, either:
- Settings → System plugins → OpenClaw Kubernetes → Configure → pick a company secret, **or**
- a Secret in the namespace (typed, not stored in shell history):
  ```sh
  read -rs KEY && kubectl -n openclaw-kubernetes create secret generic openclaw-kubernetes-anthropic \
    --from-file=ANTHROPIC_API_KEY=<(printf %s "$KEY"); unset KEY
  ```

**6. Agent:** New Agent → **OpenClaw Kubernetes** → Run test → Finish setup. The pod is created when setup finishes.
Leave **Environment** as *Local*: it is where Paperclip runs the adapter (which must reach the pod on `127.0.0.1`);
OpenClaw itself always runs in the cluster.

**Upgrade:** install the package again from the same two screens (plugin and adapter).

<details>
<summary>Install from a local checkout (development only)</summary>

```sh
npm install                      # resolves the Paperclip packages
```
- Adapter: Settings → Adapters → Install Adapter → Local path → this directory.
- Plugin (an instance admin approves the CLI login in the dashboard):
  ```sh
  paperclipai auth login --instance-admin --no-browser
  paperclipai plugin install --local <this-directory>
  paperclipai auth revoke-current
  ```
</details>

## Releasing
Tag `vX.Y.Z` matching `package.json` and push it: [`.github/workflows/publish.yml`](.github/workflows/publish.yml) publishes to npm
with provenance (trusted publishing; the very first release needs an `NPM_TOKEN` secret, delete it afterwards).

## Configuration

| Where | Setting | Default |
|---|---|---|
| Plugin (dashboard) | Anthropic API key (secret) | falls back to Secret `openclaw-kubernetes-anthropic` |
| Plugin (dashboard) | Default model | `claude-sonnet-5-5` |
| Plugin (dashboard) | Keep disk on terminate | off |
| Agent (dashboard) | Model, session key strategy, timeout (default 900 s), extra instructions | |
| ConfigMap `openclaw-kubernetes-config` | `paperclipUrl` (required) | |
| Env (Paperclip server) | `PAPERCLIP_OPENCLAW_K8S_NAMESPACE`, `PAPERCLIP_OPENCLAW_K8S_KUBECONFIG`, `PAPERCLIP_OPENCLAW_K8S_KUBECTL`, `PAPERCLIP_OPENCLAW_K8S_IMAGE` | `openclaw-kubernetes`, `~/.paperclip/openclaw-kubernetes/kubeconfig`, `/usr/local/bin/kubectl`, pinned digest |

Plugin workers do not inherit the server environment, which is why `paperclipUrl` lives in a ConfigMap.
The gateway config (`openclaw.json`) is rewritten on every pod start from these settings, so change things here, not inside the pod.

## Files
- `index.js`: adapter.
- `dist/manifest.js`, `dist/worker.js`: lifecycle plugin.
- `k8s.js`: shared Kubernetes code (manifests, kubectl wrapper, device pairing).
- `k8s/base.yaml`: namespace, ServiceAccount, Role/RoleBinding, ConfigMap.
- `.github/workflows/publish.yml`: npm release on tag.

## Known limitations
- A plugin with `agentLifecycle` is attached to **every** agent created after it is installed. For non-OpenClaw agents it only
  acknowledges, but if the plugin is disabled, new agents get stuck in "preparing".
- Agents created before the plugin was installed have no lifecycle: delete their resources by hand
  (`kubectl delete sts,svc,secret,pvc,netpol -l paperclip.ing/agent-id=<id>`).
- Only Anthropic models for now.
- Why a plugin at all: Paperclip's New Agent wizard shows credential fields only for built-in adapters, so an external adapter
  cannot receive a key during setup. Keeping the key in the plugin works around that.

## License
MIT
