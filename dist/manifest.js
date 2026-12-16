const manifest = {
  id: "arretadobit.openclaw-kubernetes",
  apiVersion: 1,
  version: "0.3.1",
  displayName: "OpenClaw Kubernetes",
  description: "Cria, pausa, retoma e remove o pod OpenClaw persistente de cada agente OpenClaw Kubernetes · arretadobit.com",
  author: "arretadobit",
  categories: ["automation"],
  capabilities: ["agents.read", "agents.lifecycle.manage", "secrets.read-ref", "ui.detailTab.register", "events.subscribe"],
  agentLifecycle: true,
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  ui: {
    slots: [
      { type: "detailTab", id: "openclaw-files", displayName: "OpenClaw", exportName: "OpenClawAgentTab", entityTypes: ["agent"] },
    ],
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      anthropicApiKey: {
        type: "string",
        format: "secret-ref",
        title: "Anthropic API key",
        description: "Opcional. Se vazio, usa o Secret openclaw-kubernetes-anthropic do namespace.",
      },
      defaultModel: {
        type: "string",
        title: "Modelo padrão",
        default: "claude-sonnet-5-5",
        enum: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
        description: "Usado quando o agente não escolhe um modelo.",
      },
      keepDataOnTerminate: {
        type: "boolean",
        title: "Manter o disco ao terminar o agente",
        default: false,
        description: "Se ligado, o PVC (memória e estado do OpenClaw) não é apagado ao terminar o agente.",
      },
    },
  },
};
export default manifest;
